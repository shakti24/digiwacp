'use strict';
/**
 * manager.js - DigiCN WACP Server manager: starts/stops OpenWA and tracks WhatsApp login state.
 *
 * OpenWA is started with:  npx @open-wa/wa-automate --config wa.config.mjs
 * All values reach wa.config.mjs through environment variables built from .env (see config.js),
 * so secrets never appear on the command line.
 *
 * State comes from OpenWA's public GET /health (connected + session.ready) plus the process we spawned.
 * Phases: stopped | starting | connecting | waiting_qr | ready | disconnected | crashed | stopping
 */
const { spawn } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const flags = require('./appconfig');
const logger = require('./logger');
const netutil = require('./netutil');
const resource = require('./resource');
const sharedSyslog = require('./syslog');

const WA_MARK = '@@WACP_MILESTONE@@'; // wa.config.mjs prints "<mark> {json}" so its progress shows up as milestones here

module.exports = function create(ctx) {
  const activity = ctx.activity;
  const ms = (step, detail, status, loc) => logger.milestone('manager', step, detail, status, { number: ctx.id, loc });
  const sysErr = (e) => sharedSyslog.add({ source: 'server', number: ctx.id, level: 'error', ...e });

  const bus = new EventEmitter();
  bus.setMaxListeners(50);

  const state = {
    phase: 'stopped', managed: false, pid: null, startedAt: null, reachable: false, health: null,
    qr: null, qrNote: null, qrVersion: 0, qrCount: 0, qrUpdatedAt: null, lastError: null, restarts: 0,
  };

  let child = null;
  let stoppingByUser = false;
  let pollTimer = null;
  let failStreak = 0;
  let lastRawQr = null;
  let qrLib;
  let hintAt = 0;
  const logBuffer = [];
  const LOG_MAX = 600;
  let lastErrLines = [];
  const CONFIG_FILE = path.join(ctx.appDir, 'wa.config.mjs');
  const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

  // ------------------------------------------------------------------ config ----
  function cfg() {
    return {
      baseUrl: ctx.baseUrl,
      port: ctx.port,
      sessionId: ctx.sessionId,
      cmd: process.env.OPENWA_CMD || 'npx',
      cmdArgs: (process.env.OPENWA_CMD_ARGS || '@open-wa/wa-automate').split(/\s+/).filter(Boolean),
      workdir: path.resolve(ctx.workdir),
      autoRestart: config.bool('AUTO_RESTART'),
      pollMs: Number(process.env.HEALTH_POLL_MS) || 2000,
      stopOnExit: config.bool('OPENWA_STOP_ON_EXIT'),
    };
  }

  /** message.deleted is always requested, so a message deleted by the other side can be marked / removed here */
  function withDeleteEvent(text) {
    if (/(^|[\s,])(all|\*|message\.deleted)([\s,]|$)/i.test(text)) return text;
    return (String(text).trim() ? text.trim().replace(/,\s*$/, '') + ', ' : '') + 'message.deleted';
  }

  /** Environment for the Server process: .env values only, never the Dashboard login. */
  function childEnv(c) {
    const env = { ...process.env };
    delete env.PANEL_PASSWORD;
    delete env.PANEL_USER;
    Object.assign(env, {
      OPENWA_API_KEY: ctx.apiKey,
      OPENWA_SESSION_ID: c.sessionId,
      OPENWA_SESSION_DIR: ctx.loginDir,
      OPENWA_PORT: String(c.port),
      OPENWA_BIND_HOST: ctx.net.server ? (ctx.net.server.host === 'auto' ? 'auto' : ctx.net.server.host) : config.get('OPENWA_BIND_HOST'),
      OPENWA_RESOURCE_SAVER: flags.RESOURCE_SAVER && flags.BROWSER_LIGHT_FLAGS ? '1' : '0',
      OPENWA_DASHBOARD: ctx.isMain && config.bool('OPENWA_DASHBOARD') ? 'true' : 'false',
      OPENWA_DASHBOARD_PORT: config.get('OPENWA_DASHBOARD_PORT'),
      WEBHOOK_ENABLED: config.bool('WEBHOOK_ENABLED') ? 'true' : 'false',
      WEBHOOK_SECRET: ctx.secret,
      WEBHOOK_EVENTS: withDeleteEvent(config.get('WEBHOOK_EVENTS')),
      WEBHOOK_URL: ctx.webhookTargetUrl(),
      WA_LICENSE_KEY: ctx.licenseKey || '',
    });
    if (flags.RESOURCE_SAVER && flags.SERVER_MAX_OLD_SPACE_MB > 0 && !/max-old-space-size/.test(env.NODE_OPTIONS || '')) {
      env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} --max-old-space-size=${Math.floor(flags.SERVER_MAX_OLD_SPACE_MB)}`.trim();
    }
    return env;
  }

  // --------------------------------------------------------------- utilities ----
  // ---- errors printed by the Server: keep the first line of each error + its stack frames, write ONE System-log entry
  const ERR_LINE = /\b(error|exception|fatal|unhandled|ECONN\w*|EADDR\w*|EACCES|ENOENT|EPERM|TypeError|ReferenceError|SyntaxError|RangeError|cannot find module|failed)\b/i;
  let pendingErr = null;
  let errWindow = { t: 0, n: 0 };
  function flushPendingErr() {
    if (!pendingErr) return;
    const p = pendingErr; pendingErr = null; clearTimeout(p.timer);
    const now = Date.now();
    if (now - errWindow.t > 60000) errWindow = { t: now, n: 0 };
    if (++errWindow.n > 30) return; // a crash loop must not flood the log
    let loc;
    for (const l of p.stack) {
      const f = logger.parseFrame(l);
      if (!f) continue;
      const shown = logger.formatLoc(f);
      if (!loc) loc = shown;
      if (!/node_modules|node:/.test(f.file)) { loc = shown; break; }
    }
    if (loc && /^(\/|[A-Za-z]:)/.test(loc)) loc = '…/' + loc.split(/[\\/]/).slice(-3).join('/'); // a frame outside this project: keep it short
    sysErr({ type: 'server_error', message: p.message, loc: flags.LOG_CALLER_LOCATION ? (loc || undefined) : undefined, data: p.stack.length ? { stack: p.stack } : undefined });
  }
  function captureStderr(line) {
    if (!flags.LOG_CAPTURE_ERRORS) return;
    if (/^\s+at\s/.test(line) && pendingErr) { if (pendingErr.stack.length < 10) pendingErr.stack.push(line.trim()); return; }
    if (!ERR_LINE.test(line)) return;
    flushPendingErr();
    pendingErr = { message: line.trim().slice(0, 400), stack: [], timer: setTimeout(flushPendingErr, 250) };
    if (pendingErr.timer.unref) pendingErr.timer.unref();
  }
  let sawOutput = false;

  // OpenWA reports problems with saving the WhatsApp login as ordinary console lines: raise them to real errors,
  // so the reason is visible in the System log / Activity instead of only scrolling past in the Terminal.
  let sessionWarned = new Set();
  function watchSessionLines(line) {
    const m = /(session_checkpoint_save_failed|session_checkpoint_reset_failed|session_save_background_start_failed|session_reauthentication_required|PORTABLE_SESSION_[A-Z_]+|session_data_listener_error)/.exec(line);
    if (!m || sessionWarned.has(m[1])) return;
    sessionWarned.add(m[1]);
    const msg = `OpenWA reported "${m[1]}" - this is about saving/restoring the WhatsApp login. Line: ${line.trim().slice(0, 300)}`;
    ms('session.problem', m[1], 'fail');
    sysErr({ type: 'session_problem', message: msg });
    activity.add('session_problem', msg, { level: 'error' });
  }
  function pushLog(stream, line) {
    if (line.startsWith(WA_MARK)) { // progress report from wa.config.mjs: a milestone, not console noise
      try {
        const m = JSON.parse(line.slice(WA_MARK.length));
        logger.milestone('wa.config', String(m.step), m.detail, m.status === 'fail' ? 'fail' : 'ok', { number: ctx.id, loc: m.loc });
      } catch { /* malformed marker: show it as a normal line below */ }
      return;
    }
    if (!sawOutput && stream !== 'sys') { sawOutput = true; ms('child.first-output', line.trim().slice(0, 80)); }
    if (stream === 'err') captureStderr(line);
    watchSessionLines(line);
    const entry = { ts: new Date().toISOString(), stream, line: line.slice(0, 600) };
    logBuffer.push(entry);
    if (logBuffer.length > LOG_MAX) logBuffer.shift();
    if (stream === 'err') { lastErrLines.push(entry.line); if (lastErrLines.length > 5) lastErrLines.shift(); }
    bus.emit('log', entry);
    if (/logged out|logout|unpaired|session (is )?(invalid|expired)|conflict|auth(entication)? failure/i.test(line)) {
      const now = Date.now();
      if (now - hintAt > 10000) {
        hintAt = now;
        activity.add('session_event', 'Server reported: ' + line.trim().slice(0, 200), { level: 'warn' });
      }
    }
  }

  function makeLineReader(stream) {
    let rest = '';
    return (chunk) => {
      rest += chunk.toString('utf8').replace(ANSI, '');
      const parts = rest.split(/\r?\n/);
      rest = parts.pop();
      for (const p of parts) if (p.trim() !== '') pushLog(stream, p);
    };
  }

  async function fetchT(url, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try { return await fetch(url, { signal: ctl.signal }); } finally { clearTimeout(t); }
  }

  function findQrString(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 4) return null;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && /qr/i.test(k) && v.length > 20) return v;
      if (v && typeof v === 'object') { const f = findQrString(v, depth + 1); if (f) return f; }
    }
    return null;
  }

  function stripQr(obj, depth = 0) {
    if (Array.isArray(obj)) return obj.map((v) => stripQr(v, depth + 1));
    if (!obj || typeof obj !== 'object' || depth > 6) return obj;
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = typeof v === 'string' && /qr/i.test(k) && v.length > 20 ? '[QR omitted]' : stripQr(v, depth + 1);
    }
    return out;
  }

  async function qrToDataUrl(raw) {
    if (raw.startsWith('data:image')) return { url: raw };
    if (/^iVBOR/.test(raw)) return { url: 'data:image/png;base64,' + raw };
    if (qrLib === undefined) { try { qrLib = require('qrcode'); } catch { qrLib = null; } }
    if (!qrLib) return { url: null, note: 'A QR code is available but the "qrcode" package is not installed. Run: npm install   (or scan the QR printed in the Console tab).' };
    try { return { url: await qrLib.toDataURL(raw, { margin: 2, width: 320 }) }; } catch (e) { return { url: null, note: 'Could not render QR: ' + e.message }; }
  }

  // ----------------------------------------------------------- phase handling ----
  function setPhase(next, detail) {
    const prev = state.phase;
    if (prev === next) return;
    state.phase = next;
    if (next === 'waiting_qr') {
      // WhatsApp refused the saved login (or it was unlinked on the phone): the copy is no good any more, never restore it again
      dropBackup('WhatsApp asked for a new login');
      ms('phase.waiting_qr', 'QR code ready to scan');
      if (prev === 'ready' || prev === 'disconnected') activity.add('session_expired', 'Session expired or logged out - new QR login required', { level: 'warn' });
      activity.add('qr_required', 'QR code ready - scan it from WhatsApp > Linked devices');
    } else if (next === 'ready') {
      ms('phase.ready', prev === 'waiting_qr' ? 'linked via QR code' : 'saved session restored');
      if (prev === 'waiting_qr') verifySessionSaved(Date.now()); // fresh link: make sure it gets written to disk
      activity.add(prev === 'waiting_qr' ? 'login_success' : 'session_restored',
        prev === 'waiting_qr' ? 'WhatsApp linked successfully via QR code' : 'Saved session restored - WhatsApp ready (no QR needed)', { level: 'success' });
      state.restarts = 0;
      checkDedicatedNumber();
      backupSession('connected');
    } else if (next === 'disconnected') {
      activity.add('session_lost', 'Connection to WhatsApp lost while the Server is still running', { level: 'warn' });
    } else if (next === 'crashed') {
      activity.add('process_crashed', detail || 'The Server stopped unexpectedly', { level: 'error' });
    }
    lastSig = JSON.stringify(snapshot());
    bus.emit('state', snapshot());
  }

  function computePhase(reachable, ready, hasQr) {
    if (stoppingByUser && child) return 'stopping';
    if (!reachable) {
      if (child) return 'starting';
      return state.phase === 'crashed' ? 'crashed' : 'stopped';
    }
    if (ready) return 'ready';
    if (hasQr) return 'waiting_qr';
    return state.phase === 'ready' || state.phase === 'disconnected' ? 'disconnected' : 'connecting';
  }

  async function pollOnce() {
    let reachable = false;
    let health = null;
    try {
      const res = await fetchT(ctx.baseUrl + '/health', 2785);
      const txt = await res.text();
      let json = null;
      try { json = JSON.parse(txt); } catch { /* not JSON */ }
      if (json && typeof json === 'object') { health = json; reachable = true; }
      else {
        health = { raw: txt.slice(0, 300) };
        // Not JSON: only believe it is the Server when we started it ourselves on a port we checked was free.
        // Otherwise it is some other program on this port (common on shared servers) - not "our Server".
        reachable = !!child;
      }
    } catch { reachable = false; }

    if (!reachable) {
      failStreak++;
      if (failStreak < 2 && state.reachable) return; // tolerate one missed poll
    } else failStreak = 0;

    if (reachable && !state.reachable) ms('health.reachable', 'GET /health answered at ' + ctx.baseUrl);
    state.reachable = reachable;
    state.health = reachable ? stripQr(health) : null;

    const ready = !!(health && health.connected === true && (!health.session || health.session.ready === true));
    const rawQr = reachable && !ready ? findQrString(health) : null;

    if (rawQr) {
      if (rawQr !== lastRawQr) {
        lastRawQr = rawQr;
        const { url, note } = await qrToDataUrl(rawQr);
        state.qr = url; state.qrNote = note || null; state.qrVersion++; state.qrCount++; state.qrUpdatedAt = new Date().toISOString();
      }
    } else if (state.qr || lastRawQr) {
      lastRawQr = null; state.qr = null; state.qrNote = null; state.qrVersion++;
    }

    const phase = computePhase(reachable, ready, !!rawQr);
    if (phase !== state.phase) setPhase(phase); else emitIfChanged();
    if (phase === 'ready' && flags.SESSION_KEEP && Date.now() - lastBackupCheck > 60000) { // keep the safety copy fresh (cheap: one stat call)
      lastBackupCheck = Date.now();
      try { if (fs.statSync(sessionFiles().file).mtime.toISOString() !== lastBackupMtime) backupSession('periodic'); } catch { /* no file yet */ }
    }
  }

  // Tell the browsers only when something actually changed (a poll that finds the same thing is not news)
  let lastSig = '';
  function emitIfChanged() {
    const snap = snapshot();
    const sig = JSON.stringify(snap);
    if (flags.RESOURCE_SAVER && sig === lastSig) return;
    lastSig = sig;
    bus.emit('state', snap);
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    const c = cfg();
    pollTimer = setTimeout(async () => {
      try { await pollOnce(); } catch { /* keep polling */ }
      schedulePoll();
    }, resource.pollInterval(c.pollMs, state.phase)); // relaxes when nobody is watching (appconfig.js RESOURCE_SAVER)
    if (pollTimer.unref) pollTimer.unref();
  }

  // ------------------------------------------------------------ public status ----
  function snapshot() {
    const c = cfg();
    return {
      phase: state.phase, managed: state.managed, pid: state.pid, startedAt: state.startedAt,
      reachable: state.reachable, hasQr: !!state.qr, qrNote: state.qrNote, qrVersion: state.qrVersion,
      qrCount: state.qrCount, qrUpdatedAt: state.qrUpdatedAt, lastError: state.lastError, restarts: state.restarts,
      health: state.health, sessionId: c.sessionId, baseUrl: c.baseUrl, workdir: c.workdir, autoRestart: c.autoRestart,
      linkedNumber: state.linkedNumber, numberCheck: state.numberCheck, dedicatedNumber: ctx.dedicatedNumber ? ctx.dedicatedNumber() : '',
      port: c.port, definedPort: ctx.configuredPort, portChanged: !!ctx.net.server && ctx.net.server.port !== ctx.configuredPort,
    };
  }
  const getQr = () => ({ qr: state.qr, version: state.qrVersion, updatedAt: state.qrUpdatedAt, note: state.qrNote });
  const getLogs = (limit = 300) => logBuffer.slice(-limit);
  /** empties the Terminal (kept in memory only - the Server's console output is never written to a file) */
  function clearLogs() { const n = logBuffer.length; logBuffer.length = 0; lastErrLines = []; return n; }

  // ----------------------------------------------------------------- actions ----
  /** soft = ask the process tree to close (lets WhatsApp Web save its login); otherwise force-close it */
  function killTree(pid, soft = false) {
    if (process.platform === 'win32') {
      spawn('taskkill', soft ? ['/pid', String(pid), '/T'] : ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else if (soft) {
      try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
      setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ } }, 8000).unref();
    }
  }

  const winQuote = (a) => (/[\s&|<>^()"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

  async function start(by = 'system') {
    if (child) return { ok: false, error: `The Server is already running (pid ${child.pid}).` };
    logger.resetRun(ctx.id);
    sawOutput = false; sessionWarned = new Set();
    ms('start.requested', `by ${by}`);
    const setup = ctx.setupStatus();
    if (!setup.ready) { ms('start.setup-ok', 'missing: ' + setup.missing.map((m) => m.label).join(', '), 'fail'); return { ok: false, error: 'Setup needed: ' + setup.missing.map((m) => m.label).join(', ') + '. Open the Settings tab.', needsSetup: true }; }
    if (!fs.existsSync(CONFIG_FILE)) { ms('start.setup-ok', 'wa.config.mjs missing', 'fail'); return { ok: false, error: 'wa.config.mjs is missing from the project folder.' }; }
    ms('start.setup-ok', 'keys and wa.config.mjs present');
    reportSessionBeforeStart(by);

    ctx.net.server = null; // forget an earlier fallback: try the defined port first again
    let c = cfg();
    try {
      const r = await fetchT(c.baseUrl + '/health', 1500);
      let h = null; try { h = JSON.parse(await r.text()); } catch { /* not JSON */ }
      if (h && typeof h === 'object' && ('connected' in h || 'session' in h)) {
        ms('start.port-resolved', 'a Server already answers at ' + c.baseUrl, 'fail');
        return { ok: false, error: `Something is already answering at ${c.baseUrl}/health (started outside the Dashboard). Stop it first, or just use it.` };
      }
      // another program (not OpenWA) owns the defined port: fine, a free port is picked below
    } catch { /* nothing listening - good */ }

    // Settle address + port. The defined ones are tried first; if the machine says no (busy, reserved, not
    // allowed, 0.0.0.0 refused) the next workable ones are used and everything that builds a URL follows.
    const bind = await netutil.findBind({ host: ctx.bindHost(), port: ctx.configuredPort });
    if (!bind.ok) {
      ms('start.port-resolved', bind.error, 'fail');
      sysErr({ type: 'bind_failed', message: bind.error, data: { attempts: bind.attempts.slice(0, 30) } });
      return { ok: false, error: bind.error + ' Change the Server address/port in Settings.' };
    }
    ctx.net.server = { host: bind.host, port: bind.port };
    c = cfg();
    if (bind.fellBack) {
      const why = bind.attempts.filter((a) => !a.ok).slice(0, 4).map((a) => `${a.host}:${a.port} ${a.code}`).join(', ');
      ms('start.port-resolved', `defined ${ctx.bindHost()}:${ctx.configuredPort} not usable (${why}) -> using ${bind.host}:${bind.port}`, 'ok');
      activity.add('server_port_changed', `Server uses ${bind.host}:${bind.port} instead of ${ctx.bindHost()}:${ctx.configuredPort} (${why || 'refused by this machine'})`, { by, level: 'warn' });
    } else ms('start.port-resolved', `${bind.host}:${bind.port}`);

    fs.mkdirSync(c.workdir, { recursive: true });
    fs.mkdirSync(ctx.loginDir, { recursive: true });
    migrateOldLoginFile(c);
    const args = [...c.cmdArgs, '--config', CONFIG_FILE];
    const env = childEnv(c);
    ms('start.env-built', `session "${c.sessionId}", webhook -> ${ctx.webhookTargetUrl()}`);

    stoppingByUser = false;
    try {
      if (process.platform === 'win32') {
        const line = [c.cmd, ...args].map(winQuote).join(' ');
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
          cwd: c.workdir, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } else {
        child = spawn(c.cmd, args, { cwd: c.workdir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      }
    } catch (e) {
      child = null;
      ctx.net.server = null;
      ms('start.spawned', e.message, 'fail');
      sysErr({ type: 'spawn_failed', message: 'Could not start the Server: ' + e.message, loc: logger.errorLocation(e) });
      return { ok: false, error: 'Could not start the Server: ' + e.message };
    }
    ms('start.spawned', `pid ${child.pid}`);

    const thisChild = child;
    Object.assign(state, { managed: true, pid: child.pid, startedAt: new Date().toISOString(), lastError: null, qr: null, phase: 'starting' });
    lastRawQr = null;
    lastErrLines = [];
    child.stdout.on('data', makeLineReader('out'));
    child.stderr.on('data', makeLineReader('err'));
    activity.add('process_start', `Server started (session "${c.sessionId}", pid ${child.pid})`, { by });
    pushLog('sys', `--- starting: ${c.cmd} ${args.join(' ')}   (work folder: ${c.workdir})`);

    child.on('error', (err) => { state.lastError = err.message; pushLog('sys', 'spawn error: ' + err.message); ms('start.spawned', err.message, 'fail'); sysErr({ type: 'spawn_error', message: 'Server process error: ' + err.message, loc: logger.errorLocation(err) }); });
    child.on('exit', (code, signal) => {
      if (child !== thisChild) return;
      const expected = stoppingByUser;
      child = null;
      Object.assign(state, { pid: null, managed: false, startedAt: null, reachable: false });
      flushPendingErr();
      ctx.net.server = null; // next start looks for the defined port again
      state.linkedNumber = null; state.numberCheck = null;
      pushLog('sys', `--- process exited (code ${code}, signal ${signal})`);
      activity.add('process_exit', `Server exited (code ${code ?? '-'}, signal ${signal ?? '-'})`, { level: expected ? 'info' : 'error' });
      if (expected) {
        stoppingByUser = false;
        Object.assign(state, { phase: 'stopped', qr: null });
        lastRawQr = null; state.qrVersion++;
        lastSig = '';
        bus.emit('state', snapshot());
      } else {
        // the last lines the Server itself printed to its error stream are usually the real reason - show them
        // directly in the Dashboard's error banner, not just "see the Console tab", since that is the whole point
        const clue = lastErrLines.filter((l) => l.trim()).slice(-2).join(' / ');
        state.lastError = `Exited with code ${code ?? '-'}.` + (clue ? ` Last message: "${clue.slice(0, 300)}"` : ' See the Console tab.');
        state.phase = 'stopped';
        setPhase('crashed', `The Server stopped unexpectedly (code ${code ?? '-'})`);
        maybeAutoRestart();
      }
    });

    lastSig = '';
    bus.emit('state', snapshot());
    schedulePoll(); // leave the slow idle interval right away: a start is happening
    return { ok: true, pid: child.pid, address: `${ctx.net.server.host}:${ctx.net.server.port}` };
  }

  function maybeAutoRestart() {
    if (!cfg().autoRestart || state.restarts >= 5) return;
    const delay = 3000 * Math.pow(2, state.restarts);
    state.restarts++;
    activity.add('auto_restart', `Auto-restart #${state.restarts} in ${Math.round(delay / 1000)}s`, { level: 'warn' });
    setTimeout(() => { if (!child) start('auto-restart'); }, delay).unref();
  }

  const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });
  function stop(by = 'system') {
    return new Promise((resolve) => {
      if (!child) return resolve({ ok: false, error: state.reachable ? 'The Server was not started by this Dashboard, so it cannot be stopped from here.' : 'The Server is not running.' });
      const target = child;
      const wasReady = state.phase === 'ready';
      const gentle = flags.SESSION_KEEP && flags.GRACEFUL_STOP;
      stoppingByUser = true;
      state.phase = 'stopping';
      lastSig = '';
      bus.emit('state', snapshot());
      schedulePoll();
      activity.add('process_stop', gentle ? 'Stop requested (gentle: the WhatsApp login is saved first)' : 'Stop requested', { by });
      ms('stop.requested', `by ${by}${gentle ? ', gentle' : ', immediate'}`);
      let exited = false;
      target.once('exit', () => { exited = true; backupSession('after stop'); setTimeout(() => resolve({ ok: true }), 50); });
      (async () => {
        if (!gentle) return killTree(target.pid);
        if (wasReady) { backupSession('before stop'); await sleep(flags.STOP_SETTLE_MS); } // let the browser write its latest login update
        if (exited) return;
        killTree(target.pid, true);
        const until = Date.now() + Math.max(1000, flags.GRACEFUL_STOP_MS);
        while (!exited && Date.now() < until) await sleep(250);
        if (!exited) { ms('stop.forced', `did not exit within ${flags.GRACEFUL_STOP_MS} ms - force-closing`, 'info'); killTree(target.pid); }
      })().catch(() => { if (!exited) killTree(target.pid); });
      setTimeout(() => resolve({ ok: !child, error: child ? 'The Server did not exit in time.' : undefined }),
        (flags.SESSION_KEEP && flags.GRACEFUL_STOP ? flags.STOP_SETTLE_MS + flags.GRACEFUL_STOP_MS : 0) + 12000).unref();
    });
  }

  async function restart(by = 'system') {
    if (child) { const r = await stop(by); if (!r.ok) return r; }
    return start(by);
  }

  /** Delete this session's saved login files so the next start shows a fresh QR. */
  async function resetSession(by = 'system', startAfter = true) {
    const c = cfg();
    if (child) { const r = await stop(by); if (!r.ok) return r; }
    else if (state.reachable) return { ok: false, error: 'The Server is running outside this Dashboard. Stop it first, then reset the login.' };

    dropBackup('login reset on purpose');
    const removed = [];
    for (const n of [`${c.sessionId}.data.json`, `${c.sessionId}.data.json.rejected`, `_IGNORE_${c.sessionId}`]) {
      const base = n.startsWith('_IGNORE_') ? c.workdir : ctx.loginDir;
      const p = path.resolve(base, n);
      if (!p.startsWith(base + path.sep)) continue;
      if (fs.existsSync(p)) {
        try { fs.rmSync(p, { recursive: true, force: true }); removed.push(n); } catch (e) { pushLog('sys', 'could not delete ' + n + ': ' + e.message); }
      }
    }
    activity.add('session_reset', removed.length ? `Login files removed (${removed.join(', ')}) - next start needs a QR scan` : 'Reset requested - no saved login files were found in the work folder', { by, level: 'warn' });
    if (startAfter) return { ...(await start(by)), removed };
    return { ok: true, removed };
  }

  // ---- is the WhatsApp login actually being SAVED? (stop/start never needs a QR when it is) ----
  // OpenWA keeps the login in <work folder>/<session>.data.json. If that file says "LOGGED OUT", is missing, or is
  // not updated after a successful link, the next start must show a QR again - that is a save problem, not a Stop policy.
  function sessionFiles() {
    const c = cfg();
    const f = path.join(ctx.loginDir, `${c.sessionId}.data.json`);
    const out = { file: f, exists: false, state: 'missing', bytes: 0, mtime: null, profile: fs.existsSync(path.join(c.workdir, `_IGNORE_${c.sessionId}`)) };
    try {
      const st = fs.statSync(f);
      out.exists = true; out.bytes = st.size; out.mtime = st.mtime.toISOString();
      if (st.size < 200) out.state = fs.readFileSync(f, 'utf8').trim().slice(0, 30) || 'empty';
      else { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); out.state = j && j.auth ? 'saved' : 'unknown format'; } catch { out.state = 'unreadable'; } }
      if (/logged out/i.test(out.state)) out.state = 'LOGGED OUT';
    } catch { /* not there */ }
    return out;
  }
  // older versions kept <session>.data.json in the Server's work folder: move it to the login folder once
  function migrateOldLoginFile(c) {
    try {
      const old = path.join(c.workdir, `${c.sessionId}.data.json`), neu = path.join(ctx.loginDir, `${c.sessionId}.data.json`);
      if (fs.existsSync(old) && fs.statSync(old).size > 100 && !fs.existsSync(neu)) { fs.copyFileSync(old, neu); fs.renameSync(old, old + '.moved'); ms('session.migrate', `login file moved to ${ctx.loginDir}`, 'ok'); }
    } catch (e) { pushLog('sys', 'could not move the old login file: ' + e.message); }
  }

  // A copy of the last GOOD login file. If the live file is ever wiped ("LOGGED OUT") although nobody logged out on
  // purpose (e.g. the Server was force-closed in the middle of an update), the copy is put back at the next start.
  const backupFile = () => sessionFiles().file + '.wacp-good';
  let lastBackupMtime = '';
  let lastBackupCheck = 0;
  function backupSession(why) {
    if (!flags.SESSION_KEEP) return false;
    try {
      const f = sessionFiles();
      if (f.state !== 'saved') return false;
      if (f.mtime === lastBackupMtime && fs.existsSync(backupFile())) return false;
      fs.copyFileSync(f.file, backupFile() + '.tmp');
      fs.renameSync(backupFile() + '.tmp', backupFile());
      lastBackupMtime = f.mtime;
      ms('session.backup', `${why}: login copy updated (${Math.round(f.bytes / 1024)} KB)`, 'info');
      return true;
    } catch (e) { pushLog('sys', 'could not back up the login file: ' + e.message); return false; }
  }
  function dropBackup(why) {
    try { if (fs.existsSync(backupFile())) { fs.rmSync(backupFile(), { force: true }); lastBackupMtime = ''; ms('session.backup', 'login copy removed: ' + why, 'info'); } } catch { /* best effort */ }
  }
  let restoredAt = 0;
  function restoreBackupIfNeeded(by) {
    if (!flags.SESSION_KEEP) return;
    const f = sessionFiles();
    if (f.state === 'saved' || !fs.existsSync(backupFile())) return;
    try {
      fs.copyFileSync(backupFile(), f.file + '.tmp');
      fs.renameSync(f.file + '.tmp', f.file);
      restoredAt = Date.now();
      ms('session.restore', `saved login was "${f.state}" - put back the last good copy`, 'ok');
      activity.add('session_restored_file', `The saved login was "${f.state}" after the last stop - the last good copy was put back, so no QR scan should be needed.`, { by, level: 'warn' });
    } catch (e) { pushLog('sys', 'could not restore the login copy: ' + e.message); }
  }

  function reportSessionBeforeStart(by) {
    restoreBackupIfNeeded(by);
    const f = sessionFiles();
    if (f.state === 'saved') { ms('start.session-files', `login saved (${Math.round(f.bytes / 1024)} KB, updated ${f.mtime})`, 'info'); return; }
    const why = f.state === 'missing' ? 'no saved login file' : `saved login is "${f.state}"`;
    ms('start.session-files', `${why} at ${f.file} - a QR scan will be needed`, 'info');
    activity.add('session_files', `${why} in ${path.dirname(f.file)} - this start will ask for a QR scan`, { by, level: 'warn' });
  }
  let verifyTimer = null;
  function verifySessionSaved(linkedAt) {
    clearTimeout(verifyTimer);
    verifyTimer = setTimeout(() => {
      const f = sessionFiles();
      const fresh = f.mtime && new Date(f.mtime).getTime() >= linkedAt - 5000;
      if (f.state === 'saved' && fresh) { ms('session.saved', `login file updated ${f.mtime}`, 'info'); return; }
      let msg = `WhatsApp is linked but the login was NOT saved (${f.file}: ${f.state === 'saved' ? 'not updated since linking' : f.state}). After Stop/Start a QR scan will be needed again. Check that this folder is writable, not locked by OneDrive/antivirus, and that the Server is not being force-closed.`;
      const rel = logBuffer.filter((e) => /session|checkpoint|portable|persist|encrypt|EACCES|EPERM|ENOENT/i.test(e.line)).slice(-6).map((e) => e.line.trim().slice(0, 240));
      if (rel.length) msg += ' Related Terminal lines: ' + rel.join(' || ');
      ms('session.saved', f.state, 'fail');
      sysErr({ type: 'session_not_saved', message: msg, data: f });
      activity.add('session_not_saved', msg, { level: 'error' });
    }, 25000);
    if (verifyTimer.unref) verifyTimer.unref();
  }

  // ---- dedicated number: a client may be limited to ONE WhatsApp number (platform.js, "dedicatedNumber")
  state.linkedNumber = null;
  state.numberCheck = null; // null | { ok, expected, actual, note }
  const digitsOf = (v) => String(v || '').replace(/\D/g, '');
  function findLinkedNumber(obj, depth = 0) {
    if (!obj || depth > 5) return null;
    if (typeof obj === 'string') { const m = /(\d{7,15})@(?:c\.us|s\.whatsapp\.net)/.exec(obj); return m ? m[1] : null; }
    if (typeof obj !== 'object') return null;
    for (const k of ['wid', 'me', 'id', '_serialized', 'user', 'number', 'phone', 'host']) { // likely fields first
      if (k in obj) { const r = findLinkedNumber(obj[k], depth + 1); if (r) return r; if (/^(user|number|phone)$/.test(k) && /^\d{7,15}$/.test(String(obj[k]))) return String(obj[k]); }
    }
    for (const v of Object.values(obj)) { const r = findLinkedNumber(v, depth + 1); if (r) return r; }
    return null;
  }
  async function readLinkedNumber() {
    for (const p of ['/api/session/getMe', '/api/session/getHostNumber']) {
      try {
        const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 5000);
        const r = await fetch(ctx.baseUrl + p, { headers: { 'X-API-Key': ctx.apiKey }, signal: ctl.signal }).finally(() => clearTimeout(t));
        const txt = await r.text();
        let j = null; try { j = JSON.parse(txt); } catch { j = txt; }
        const n = findLinkedNumber(j) || (typeof j === 'object' && j && typeof j.data === 'string' && /^\+?\d{7,15}$/.test(j.data.trim()) ? digitsOf(j.data) : null);
        if (n) return n;
      } catch { /* try the next one */ }
    }
    return null;
  }
  async function checkDedicatedNumber(attempt = 0) {
    const want = digitsOf(ctx.dedicatedNumber ? ctx.dedicatedNumber() : '');
    if (!want) { state.numberCheck = null; return; }
    const got = await readLinkedNumber();
    if (!got) {
      if (attempt < 4) { const t = setTimeout(() => checkDedicatedNumber(attempt + 1), 3000); if (t.unref) t.unref(); return; }
      state.numberCheck = { ok: null, expected: want, actual: null, note: 'The linked WhatsApp number could not be read, so the dedicated-number rule could not be checked.' };
      ms('number.check', state.numberCheck.note, 'fail');
      activity.add('number_unverified', state.numberCheck.note, { level: 'warn' });
      bus.emit('state', snapshot());
      return;
    }
    state.linkedNumber = got;
    const same = got === want || got.endsWith(want) || want.endsWith(got);
    state.numberCheck = { ok: same, expected: want, actual: got };
    ms('number.check', same ? `linked number matches the dedicated number` : `linked ${got} but only ${want} is allowed`, same ? 'ok' : 'fail');
    if (same) { bus.emit('state', snapshot()); return; }
    const msg = `This connection is dedicated to +${want}, but +${got} was linked.` + (flags.ENFORCE_DEDICATED_NUMBER ? ' The Server was stopped and that login removed. Scan the QR with the right number.' : ' (ENFORCE_DEDICATED_NUMBER is off, so it keeps running.)');
    activity.add('wrong_number', msg, { level: 'error' });
    sysErr({ type: 'wrong_number', message: msg, data: { expected: want, linked: got } });
    state.lastError = msg;
    if (flags.ENFORCE_DEDICATED_NUMBER) { dropBackup('wrong number linked'); await resetSession('dedicated-number rule', false); state.lastError = msg; state.linkedNumber = null; }
    bus.emit('state', snapshot());
  }

  function init() {
    schedulePoll();
    pollOnce().catch(() => {});
  }

  async function shutdown() {
    clearTimeout(pollTimer);
    if (child && cfg().stopOnExit) {
      activity.add('process_stop', 'Dashboard is shutting down - stopping the Server', { by: 'dashboard' });
      await stop('dashboard');
    }
  }

  return { bus, init, shutdown, checkDedicatedNumber, clearLogs, start, stop, restart, resetSession, snapshot, getQr, getLogs, cfg };
};
