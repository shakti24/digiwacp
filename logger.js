'use strict';
/**
 * logger.js - who-triggered-it (file:line), milestones, and error capture for the admin logs.
 *
 * - callerLocation()   "manager.js:271" of the code that called syslog.add / activity.add / milestone
 * - milestone(...)     named checkpoints per part (app, platform, manager, wa.config) -> admin "Milestones" tab
 * - installErrorCapture(...)  uncaught exceptions + unhandled rejections -> System log (level error)
 *
 * Everything here is switched by appconfig.js and is admin-only (never sent to the client view).
 */
const path = require('path');
const { fileURLToPath } = require('url');
const flags = require('./appconfig');

const ROOT = __dirname;
// frames from these files are "the logger itself", never "who triggered it"
// one-line helpers that only forward to the logger (e.g. `const ms = (...) => logger.milestone(...)`): the line that CALLED them is what we want
const WRAPPERS = new Set(['ms', 'sysErr', 'sysAdd', 'logSys']);
const SKIP = new Set(['logger.js', 'syslog.js', 'activity.js', 'jsonlog.js'].map((f) => path.join(ROOT, f)));

/** parse one "at fn (file:line:col)" stack line -> { file, line } or null */
function parseFrame(raw) {
  let s = String(raw).trim();
  if (!s.startsWith('at ')) return null;
  s = s.slice(3);
  let fn = '';
  if (s.endsWith(')')) { const p = s.lastIndexOf(' ('); if (p >= 0) { fn = s.slice(0, p).trim().split(/[ .]/).pop(); s = s.slice(p + 2, -1); } }
  const m = /^(.*):(\d+):(\d+)$/.exec(s);
  if (!m) return null;
  let file = m[1];
  if (file.startsWith('node:') || file === 'native' || file.startsWith('<anonymous>')) return null;
  if (file.startsWith('file://')) { try { file = fileURLToPath(file); } catch { return null; } }
  return { file: path.normalize(file), line: Number(m[2]), fn };
}

function pretty(f) {
  const rel = path.relative(ROOT, f.file);
  const shown = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : f.file;
  return `${shown.split(path.sep).join('/')}:${f.line}`;
}

/** "file.js:line" of the first code outside the logging modules, or undefined when the feature is off */
function callerLocation() {
  if (!flags.LOG_CALLER_LOCATION) return undefined;
  const keep = Error.stackTraceLimit;
  Error.stackTraceLimit = 25;
  const stack = new Error().stack;
  Error.stackTraceLimit = keep;
  for (const raw of String(stack).split('\n').slice(1)) {
    const f = parseFrame(raw);
    if (f && !SKIP.has(f.file) && !WRAPPERS.has(f.fn)) return pretty(f);
  }
  return undefined;
}

/** best "file:line" for an Error: first frame inside this project (not node_modules), else the first frame */
function errorLocation(err) {
  if (!flags.LOG_CALLER_LOCATION || !err || !err.stack) return undefined;
  let first = null;
  for (const raw of String(err.stack).split('\n')) {
    const f = parseFrame(raw);
    if (!f) continue;
    first = first || f;
    if (!f.file.includes(`${path.sep}node_modules${path.sep}`) && path.relative(ROOT, f.file).indexOf('..') !== 0) return pretty(f);
  }
  return first ? pretty(first) : undefined;
}

// ------------------------------------------------------------------ milestones ----
// The planned checkpoints, in order. The admin "Milestones" tab shows each as done / failed / waiting,
// so you can see exactly how far startup (or a Server start) got. manager + wa.config restart from
// scratch every time a number's Server is started.
const PLAN = {
  app: [
    ['config.loaded', 'config.json + .env loaded'],
    ['secrets.ready', 'Secure keys present'],
    ['modules.loaded', 'Core modules loaded'],
    ['platform.ready', 'Numbers loaded (platform)'],
    ['http.created', 'HTTP server created'],
    ['listen.resolved', 'Address and port settled'],
    ['listening', 'Dashboard listening'],
    ['numbers.initialised', 'Number managers initialised'],
    ['webhook.started', 'Webhook receiver started'],
    ['autostart.done', 'Server auto-start handled'],
    ['ready', 'Dashboard fully ready'],
  ],
  platform: [
    ['load.begin', 'Reading data/platform.json'],
    ['db.ready', 'Number database ready'],
    ['migrate.done', 'Old files migrated'],
    ['numbers.built', 'Every number built'],
    ['keys.indexed', 'API keys indexed'],
  ],
  manager: [
    ['start.requested', 'Start requested'],
    ['start.setup-ok', 'Setup (keys) checked'],
    ['start.session-files', 'Saved login checked'],
    ['start.port-resolved', 'Server address and port settled'],
    ['start.env-built', 'Environment for the Server prepared'],
    ['start.spawned', 'Server process spawned'],
    ['child.first-output', 'Server printed its first output'],
    ['health.reachable', 'Server answers /health'],
    ['phase.waiting_qr', 'Waiting for QR scan'],
    ['phase.ready', 'WhatsApp connected'],
    ['session.saved', 'Login saved to disk'],
  ],
  'wa.config': [
    ['loaded', 'wa.config.mjs loaded'],
    ['env.read', 'Settings read'],
    ['config.built', 'Server configuration built'],
    ['exported', 'Configuration handed to OpenWA'],
  ],
};
const PARTS = Object.keys(PLAN);
const board = new Map(); // `${number}|${part}` -> Map(step -> {ts, status, detail, loc})
const listeners = new Set();
let sink = null; // set by syslog.js to avoid a require cycle: (entry) => void

// app + platform describe the whole program (one run), manager + wa.config describe one number's Server
const GLOBAL = new Set(['app', 'platform']);
const boardOf = (number, part) => {
  const k = `${GLOBAL.has(part) ? 'main' : number}|${part}`;
  if (!board.has(k)) board.set(k, new Map());
  return board.get(k);
};

/**
 * Record a checkpoint. status: 'ok' (default) | 'fail' | 'info'.
 * opts: { number, loc } - loc lets wa.config.mjs (a separate process) pass its own file:line.
 */
function milestone(part, step, detail, status = 'ok', opts = {}) {
  if (!flags.MILESTONES_ENABLED) return null;
  const number = GLOBAL.has(part) ? 'main' : (opts.number || 'main');
  const ts = new Date().toISOString();
  const loc = opts.loc || callerLocation();
  boardOf(number, part).set(step, { ts, status, detail: detail || '', loc });
  const entry = { part, step, status, detail: detail || '', loc, number, ts };
  if (sink) {
    try {
      sink({
        source: 'milestone', origin: 'milestone', type: `${part}.${step}`, number, ts, loc,
        level: status === 'fail' ? 'error' : 'info',
        message: `[${part}] ${stepLabel(part, step)}${detail ? ' - ' + detail : ''}${status === 'fail' ? '  (FAILED)' : ''}`,
      });
    } catch { /* logging must never break the caller */ }
  }
  for (const fn of listeners) { try { fn(entry); } catch { /* ignore */ } }
  return entry;
}

const stepLabel = (part, step) => ((PLAN[part] || []).find((s) => s[0] === step) || [null, step])[1];

/** forget the manager + wa.config progress of one number (called when its Server is started again) */
function resetRun(number = 'main') {
  board.delete(`${number}|manager`);
  board.delete(`${number}|wa.config`);
}

/** the checklist for the admin page: per part, every planned step with its status */
function snapshot(number = 'main') {
  return PARTS.map((part) => {
    const got = boardOf(number, part);
    const steps = PLAN[part].map(([id, label]) => {
      const g = got.get(id);
      return { id, label, status: g ? g.status : 'waiting', ts: g ? g.ts : null, detail: g ? g.detail : '', loc: g ? g.loc : null };
    });
    for (const [id, g] of got) if (!PLAN[part].some((s) => s[0] === id)) steps.push({ id, label: id, status: g.status, ts: g.ts, detail: g.detail, loc: g.loc });
    const done = steps.filter((s) => s.status === 'ok' || s.status === 'info').length;
    const failed = steps.some((s) => s.status === 'fail');
    const last = [...steps].reverse().find((s) => s.status !== 'waiting');
    return { part, steps, done, total: PLAN[part].length, failed, lastStep: last ? last.label : null };
  });
}

const onMilestone = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const setSink = (fn) => { sink = fn; };

// ------------------------------------------------------------------- errors ----
let installed = false;
/**
 * Catch what would otherwise vanish. report(entry) must record it (System log); fatal() is called
 * after an uncaught exception so the app can stop its Server cleanly.
 */
function installErrorCapture({ report, fatal }) {
  if (installed || !flags.LOG_CAPTURE_ERRORS) return;
  installed = true;
  const describe = (e) => (e instanceof Error ? e : new Error(typeof e === 'string' ? e : JSON.stringify(e)));
  process.on('uncaughtException', (raw, origin) => {
    const err = describe(raw);
    try { report({ source: 'exception', type: 'uncaught_exception', level: 'error', message: `${err.name}: ${err.message}`, loc: errorLocation(err), data: { origin, stack: String(err.stack || '').split('\n').slice(0, 12) } }); } catch { /* ignore */ }
    console.error('Uncaught exception:', err);
    if (flags.EXIT_ON_UNCAUGHT_EXCEPTION && typeof fatal === 'function') fatal(err);
  });
  process.on('unhandledRejection', (raw) => {
    const err = describe(raw);
    try { report({ source: 'exception', type: 'unhandled_rejection', level: 'error', message: `${err.name}: ${err.message}`, loc: errorLocation(err), data: { stack: String(err.stack || '').split('\n').slice(0, 12) } }); } catch { /* ignore */ }
    console.error('Unhandled promise rejection:', err);
  });
}

module.exports = { callerLocation, errorLocation, parseFrame, formatLoc: pretty, milestone, resetRun, snapshot, onMilestone, setSink, installErrorCapture, PLAN, stepLabel };
