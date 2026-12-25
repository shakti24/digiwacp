'use strict';
/**
 * config.js - ALL DigiCN WACP settings.
 *
 *   .env         -> secrets only:  OPENWA_API_KEY, WEBHOOK_SECRET, PANEL_PASSWORD
 *   config.json  -> every other setting (nested by group, easy to read and edit)
 *
 * FIELDS describes each setting (label, type, default, validation, storage, what needs a restart).
 * The Settings page is built from FIELDS - adding a setting means adding one entry here.
 * Test/override: a real environment variable DIGICN_<KEY> (e.g. DIGICN_OPENWA_URL) beats config.json.
 * Secret values are never sent to the browser.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const ENV_FILE = path.join(ROOT, '.env');
const ENV_EXAMPLE = path.join(ROOT, '.env.example');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const REAL_ENV = { ...process.env }; // snapshot before .env is read
const PLACEHOLDERS = new Set(['', 'your-api-key-here', 'change-me-to-a-long-random-key', 'change-me', 'changeme', 'your-secret-here']);
const flags = require('./appconfig');
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

// ------------------------------------------------------------- validators ----
const rx = (re, msg) => (v) => (re.test(v) ? null : msg);
const port = (v) => (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 65535 ? null : 'Enter a port between 1 and 65535.');
const int = (min, max) => (v) => (Number.isInteger(Number(v)) && Number(v) >= min && Number(v) <= max ? null : `Enter a whole number between ${min} and ${max}.`);
const httpUrl = (v) => {
  try { return /^https?:$/.test(new URL(v).protocol) ? null : 'Must start with http:// or https://'; }
  catch { return 'Enter a valid address, e.g. http://127.0.0.1:8080'; }
};
const secret = (min) => (v) => {
  if (PLACEHOLDERS.has(v.toLowerCase())) return 'Replace the placeholder with a real value.';
  if (!/^[\x21-\x7E]+$/.test(v)) return 'Use visible characters only (no spaces).';
  return v.length >= min ? null : `Use at least ${min} characters.`;
};
const host = rx(/^[A-Za-z0-9.:-]{1,100}$/, 'Enter an IP address or host name.');

// ----------------------------------------------------------------- fields ----
// apply: 'live' = immediately | 'webhook' = Webhook restarts itself | 'server' = Server restart | 'dashboard' = restart start.bat
const GROUPS = [
  { id: 'server', title: 'DigiCN WACP Server', desc: 'The WhatsApp engine (OpenWA) that this Dashboard starts and controls.' },
  { id: 'webhook', title: 'DigiCN WACP Webhook', desc: 'Receives incoming messages, delivery ticks and events from the Server.' },
  { id: 'dashboard', title: 'DigiCN WACP Dashboard', desc: 'This website.' },
  { id: 'numbers', title: 'Mobile numbers', desc: 'How numbers are typed and sent.' },
  { id: 'logs', title: 'Logs & history', desc: 'How long records are kept on this computer.' },
  { id: 'advanced', title: 'Advanced', desc: 'Change only if you know you need to.' },
];

const FIELDS = [
  // ---- Server
  { key: 'OPENWA_API_KEY', group: 'server', label: 'API key', type: 'secret', required: true, apply: ['server'], validate: secret(8),
    help: 'Password the Dashboard uses to talk to the Server. Created automatically on first start. Stored in .env.' },
  { key: 'OPENWA_SESSION_ID', json: 'server.sessionId', group: 'server', label: 'Session name', type: 'text', def: 'main', apply: ['server'],
    validate: rx(/^[A-Za-z0-9_-]{1,40}$/, 'Letters, digits, - and _ only (max 40).'),
    help: 'Name of the saved WhatsApp login. Changing it means scanning a new QR code.' },
  { key: 'OPENWA_URL', json: 'server.url', group: 'server', label: 'Server address', type: 'text', def: 'http://127.0.0.1:8080', apply: ['server'], validate: httpUrl,
    help: 'Where the Server listens. The port in this address is the port it starts on.' },
  { key: 'OPENWA_BIND_HOST', json: 'server.bindHost', group: 'server', label: 'Listen on', type: 'text', def: '127.0.0.1', apply: ['server'], validate: host,
    help: '127.0.0.1 = reachable from this computer only (recommended). If the machine refuses an address or port, a working one is found automatically (appconfig.js).' },
  { key: 'OPENWA_AUTOSTART', json: 'server.autoStart', group: 'server', label: 'Start Server automatically', type: 'bool', def: 'true', apply: ['live'],
    help: 'Start the Server whenever the Dashboard starts (start.bat starts everything).' },
  { key: 'AUTO_RESTART', json: 'server.autoRestart', group: 'server', label: 'Restart Server if it crashes', type: 'bool', def: 'true', apply: ['live'],
    help: 'Up to 5 attempts with growing delay.' },
  { key: 'OPENWA_DASHBOARD', json: 'server.builtinDashboard', group: 'server', label: 'Also run OpenWA built-in dashboard', type: 'bool', def: 'false', apply: ['server'],
    help: 'Optional second dashboard from OpenWA itself. Not needed for normal use.' },
  { key: 'OPENWA_DASHBOARD_PORT', json: 'server.builtinDashboardPort', group: 'server', label: 'OpenWA built-in dashboard port', type: 'number', def: '3002', apply: ['server'], validate: port,
    help: 'Must differ from the Dashboard port.' },

  // ---- Webhook
  { key: 'WEBHOOK_ENABLED', json: 'webhook.enabled', group: 'webhook', label: 'Receive incoming messages (webhook)', type: 'bool', def: 'true', apply: ['webhook', 'server'],
    help: 'Turn off to stop receiving replies, delivery ticks and events.' },
  { key: 'WEBHOOK_SECRET', group: 'webhook', label: 'Webhook secret', type: 'secret', requiredIf: () => bool('WEBHOOK_ENABLED'), apply: ['webhook', 'server'], validate: secret(8),
    help: 'Shared password between the Server and the Webhook (sent as X-Webhook-Secret). Created automatically. Stored in .env.' },
  { key: 'WEBHOOK_EVENTS', json: 'webhook.events', group: 'webhook', label: 'Events to receive', type: 'text',
    def: 'message.received, ack.changed, session.logout, session.state.changed', apply: ['server'],
    validate: rx(/^[\w.*-]+(\s*,\s*[\w.*-]+)*$/, 'Comma-separated event names, e.g. message.received, ack.changed'),
    help: 'Comma-separated. ack.changed gives the delivered/read ticks. Add message.any to also show messages you send from your phone. Use "all" for everything.' },
  { key: 'WEBHOOK_HOST', json: 'webhook.host', group: 'webhook', label: 'Listen on', type: 'text', def: '127.0.0.1', apply: ['webhook', 'server'], validate: host,
    help: '127.0.0.1 is right when the Server runs on this same computer.' },
  { key: 'WEBHOOK_PORT', json: 'webhook.port', group: 'webhook', label: 'Port', type: 'number', def: '2786', apply: ['webhook', 'server'], validate: port,
    help: 'Webhook address becomes http://host:port/webhook' },

  // ---- Dashboard
  { key: 'PANEL_HOST', json: 'dashboard.host', group: 'dashboard', label: 'Listen on', type: 'text', def: '127.0.0.1', apply: ['dashboard'], validate: host,
    help: '127.0.0.1 = this computer only. 0.0.0.0 (or "auto") = reachable from other devices, a password is then required. If a server rejects 0.0.0.0, the alternatives (:: / default / 127.0.0.1) are tried automatically.' },
  { key: 'PANEL_PORT', json: 'dashboard.port', group: 'dashboard', label: 'Port', type: 'number', def: '2785', apply: ['dashboard'], validate: port,
    help: 'Preferred port. If the server does not allow it (busy / reserved), the next free one is used and shown on the Dashboard. A PORT value from a hosting platform always wins.' },
  { key: 'PANEL_USER', json: 'dashboard.user', group: 'dashboard', label: 'Login name', type: 'text', def: 'admin', apply: ['live'],
    validate: rx(/^[\w.@-]{1,40}$/, 'Letters, digits and . _ @ - only.') },
    { key: 'PANEL_SECRET', group: 'dashboard', label: 'Login Secret', type: 'secret', clearable: true, apply: ['live'], validate: secret(4),
    help: 'Optional on this computer. Takes effect immediately - your browser will sign in again. Stored in .env.' },
  { key: 'PANEL_PASSWORD', group: 'dashboard', label: 'Login password', type: 'secret', clearable: true, apply: ['live'], validate: secret(6),
    help: 'Optional on this computer. Takes effect immediately - your browser will sign in again. Stored in .env.' },

  // ---- Numbers
  { key: 'INTERNATIONAL_MODE', json: 'numbers.internationalMode', group: 'numbers', label: 'International mode', type: 'bool', def: 'false', apply: ['live'],
    help: 'OFF: type 10-digit mobile numbers, the country code is added for you (India: no +91 needed).  ON: type the full number with country code (any country).' },
  { key: 'DEFAULT_COUNTRY_CODE', json: 'numbers.defaultCountryCode', group: 'numbers', label: 'Default country code', type: 'text', def: '91', apply: ['live'],
    validate: rx(/^\d{1,3}$/, 'Digits only, e.g. 91 for India.'),
    help: 'Added to numbers when International mode is OFF. India = 91.' },

  // ---- Logs
  { key: 'LOG_RETENTION_DAYS', json: 'logs.retentionDays', group: 'logs', label: 'System log & webhook events: keep for (days)', type: 'number', def: '7', apply: ['live'], validate: int(1, 365),
    help: 'The System log records every API call and webhook event. Older records are deleted automatically.' },
  { key: 'ACTIVITY_RETENTION_DAYS', json: 'logs.activityRetentionDays', group: 'logs', label: 'App log: keep for (days)', type: 'number', def: '30', apply: ['live'], validate: int(1, 365) },
  { key: 'CHAT_HISTORY_DAYS', json: 'logs.chatHistoryDays', group: 'logs', label: 'Chat history: keep for (days)', type: 'number', def: '0', apply: ['live'], validate: int(0, 3650),
    help: '0 = keep until you clear it (the newest 5000 messages are kept).' },
  { key: 'LOG_API_BODIES', json: 'logs.apiBodies', group: 'logs', label: 'Store full API request/response in System log', type: 'bool', def: 'true', apply: ['live'],
    help: 'Message text is included. Turn off if you do not want message contents in the log.' },

  // ---- Advanced
  { key: 'OPENWA_WORKDIR', json: 'advanced.workDir', group: 'advanced', label: 'Server work folder', type: 'text', def: '', apply: ['server'],
    help: 'Where the Server runs and keeps the saved login files. Empty = this project folder.' },
  { key: 'OPENWA_STOP_ON_EXIT', json: 'advanced.stopServerOnExit', group: 'advanced', label: 'Stop Server when Dashboard closes', type: 'bool', def: 'true', apply: ['live'] },
  { key: 'OPENWA_TIMEOUT_MS', json: 'advanced.sendTimeoutMs', group: 'advanced', label: 'Send timeout (ms)', type: 'number', def: '15000', apply: ['live'], validate: int(1000, 120000) },
  { key: 'SEND_GAP_MS', json: 'advanced.sendGapMs', group: 'advanced', label: 'Send queue: minimum gap between messages (ms)', type: 'number', def: '1500', apply: ['live'], validate: int(0, 60000),
    help: 'Messages of one WhatsApp number are sent one after another with at least this pause. 0 = no pause. Protects the number from being flagged for bursts.' },
  { key: 'SEND_QUEUE_MAX', json: 'advanced.sendQueueMax', group: 'advanced', label: 'Send queue: most messages waiting', type: 'number', def: '100', apply: ['live'], validate: int(1, 10000),
    help: 'When this many are already waiting, new sends are refused with "queue full" instead of piling up.' },
  { key: 'MAX_MESSAGE_LENGTH', json: 'advanced.maxMessageLength', group: 'advanced', label: 'Max message length', type: 'number', def: '4096', apply: ['live'], validate: int(1, 65536) },
];
const FIELD_MAP = new Map(FIELDS.map((f) => [f.key, f]));
const SECRET_KEYS = FIELDS.filter((f) => f.type === 'secret').map((f) => f.key);

// ---------------------------------------------------------------- storage ----
let cfg = {};       // parsed config.json
let loaded = false;

const getPath = (obj, p) => p.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
function setPath(obj, p, v) {
  const parts = p.split('.');
  let o = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!o[parts[i]] || typeof o[parts[i]] !== 'object') o[parts[i]] = {};
    o = o[parts[i]];
  }
  o[parts[parts.length - 1]] = v;
}
const typed = (f, s) => (f.type === 'bool' ? s === 'true' : f.type === 'number' ? Number(s) : s);

function buildDefaults() {
  const out = {};
  for (const f of FIELDS) if (f.json) setPath(out, f.json, typed(f, String(f.def === undefined ? '' : f.def)));
  return out;
}

function writeAtomic(file, text, mode) {
  if (fs.existsSync(file)) { try { fs.copyFileSync(file, file + '.bak'); } catch { /* best effort */ } }
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

function writeConfigFile() {
  writeAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n');
}

/** Creates config.json and .env when missing (first run). */
function ensureFiles() {
  const created = [];
  if (!fs.existsSync(CONFIG_FILE)) { cfg = buildDefaults(); writeConfigFile(); created.push('config.json'); }
  if (!fs.existsSync(ENV_FILE)) {
    if (fs.existsSync(ENV_EXAMPLE)) fs.copyFileSync(ENV_EXAMPLE, ENV_FILE);
    else fs.writeFileSync(ENV_FILE, SECRET_KEYS.map((k) => `${k}=`).join('\n') + '\n', { mode: 0o600 });
    created.push('.env');
  }
  return created;
}

function parseEnv(text) {
  const map = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (v.length > 1 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    if (!map.has(m[1])) map.set(m[1], v);
  }
  return map;
}

function readConfigFile() {
  try {
    const j = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    cfg = j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch (e) {
    cfg = {};
    if (fs.existsSync(CONFIG_FILE)) console.error('config.json could not be read (' + e.message + ') - using defaults.');
  }
}

/** Load .env (secrets only) and config.json. Safe to call many times. */
function load({ force = false } = {}) {
  if (loaded && !force) return;
  loaded = true;
  readConfigFile();
  if (fs.existsSync(ENV_FILE)) {
    const env = parseEnv(fs.readFileSync(ENV_FILE, 'utf8'));
    for (const k of SECRET_KEYS) {
      if (env.has(k) && (force || REAL_ENV[k] === undefined)) process.env[k] = env.get(k);
    }
  }
}
const reload = () => load({ force: true });

// ----------------------------------------------------------------- access ----
function get(key) {
  // hand-edited port overrides in appconfig.js (0 = off): they win over Settings / config.json
  if (key === 'PANEL_PORT' && flags.PANEL_PORT > 0) return String(flags.PANEL_PORT);
  if (key === 'WEBHOOK_PORT' && flags.WEBHOOK_PORT > 0) return String(flags.WEBHOOK_PORT);
  if (key === 'OPENWA_URL' && flags.OPENWA_PORT > 0) {
    try { const u = new URL(getRaw('OPENWA_URL')); u.port = String(flags.OPENWA_PORT); return u.toString().replace(/\/+$/, ''); } catch { /* use the stored value */ }
  }
  return getRaw(key);
}
function getRaw(key) {
  const f = FIELD_MAP.get(key);
  if (!f) return String(process.env[key] === undefined ? '' : process.env[key]).trim();
  if (f.type === 'secret') return String(process.env[key] === undefined ? '' : process.env[key]).trim();
  const over = REAL_ENV['DIGICN_' + key];
  if (over !== undefined && String(over).trim() !== '') return String(over).trim();
  const v = getPath(cfg, f.json);
  const s = v === undefined || v === null ? '' : String(v).trim();
  return s === '' && f.def !== undefined ? f.def : s;
}
const stored = (f) => {
  const v = f.type === 'secret' ? process.env[f.key] : getPath(cfg, f.json);
  return v === undefined || v === null ? '' : String(v).trim();
};
const bool = (key) => ['true', '1', 'yes', 'on'].includes(get(key).toLowerCase());
const num = (key) => { const n = Number(get(key)); return Number.isFinite(n) ? n : Number((FIELD_MAP.get(key) || {}).def) || 0; };
const isPlaceholder = (v) => PLACEHOLDERS.has(String(v || '').trim().toLowerCase());
const isLoopback = (h) => LOOPBACK.has(String(h || '').toLowerCase());

const openwaBaseUrl = () => get('OPENWA_URL').replace(/\/+$/, '');
function openwaPort() {
  try { const u = new URL(get('OPENWA_URL')); return Number(u.port) || (u.protocol === 'https:' ? 443 : 80); } catch { return 8080; }
}
/** Address the Server (OpenWA) should POST webhook events to. */
function webhookTargetUrl() {
  return `http://${require('./netutil').connectHost(get('WEBHOOK_HOST'))}:${num('WEBHOOK_PORT')}/webhook`;
}

const isRequired = (f) => (typeof f.requiredIf === 'function' ? !!f.requiredIf() : !!f.required);
const secretUsable = (key) => { const v = get(key); return v.length >= 8 && !isPlaceholder(v); };

function setupStatus() {
  const missing = [];
  if (!secretUsable('OPENWA_API_KEY')) missing.push({ key: 'OPENWA_API_KEY', label: 'Server API key' });
  if (bool('WEBHOOK_ENABLED') && !secretUsable('WEBHOOK_SECRET')) missing.push({ key: 'WEBHOOK_SECRET', label: 'Webhook secret' });
  return { ready: missing.length === 0, missing };
}

/** First run: create strong random secrets so everything starts without manual setup. */
function ensureSecrets() {
  const make = [];
  if (!secretUsable('OPENWA_API_KEY')) make.push('OPENWA_API_KEY');
  if (bool('WEBHOOK_ENABLED') && !secretUsable('WEBHOOK_SECRET')) make.push('WEBHOOK_SECRET');
  if (!make.length) return [];
  const updates = {};
  for (const k of make) updates[k] = crypto.randomBytes(24).toString('hex');
  writeEnvFile(updates);
  for (const k of make) process.env[k] = updates[k];
  return make;
}

function publicSettings() {
  return {
    envFile: path.basename(ENV_FILE),
    configFile: path.basename(CONFIG_FILE),
    setup: setupStatus(),
    groups: GROUPS.map((g) => ({
      ...g,
      fields: FIELDS.filter((f) => f.group === g.id).map((f) => ({
        key: f.key, label: f.label, type: f.type, help: f.help || '', def: f.def === undefined ? '' : f.def,
        required: isRequired(f), clearable: !!f.clearable, apply: f.apply,
        store: f.type === 'secret' ? '.env' : 'config.json',
        value: f.type === 'secret' ? '' : stored(f),
        isSet: f.type === 'secret' ? stored(f) !== '' && !isPlaceholder(stored(f)) : undefined,
      })),
    })),
  };
}

// ---------------------------------------------------------------- writing ----
function writeEnvFile(updates) {
  const exists = fs.existsSync(ENV_FILE);
  const text = exists ? fs.readFileSync(ENV_FILE, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text === '' ? [] : text.split(/\r?\n/);
  const pending = new Map(Object.entries(updates));

  for (let i = 0; i < lines.length && pending.size; i++) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(lines[i]);
    if (m && pending.has(m[1])) { lines[i] = `${m[1]}=${pending.get(m[1])}`; pending.delete(m[1]); }
  }
  if (pending.size) {
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (lines.length) lines.push('');
    for (const [k, v] of pending) lines.push(`${k}=${v}`);
  }
  if (lines[lines.length - 1] !== '') lines.push('');
  writeAtomic(ENV_FILE, lines.join(eol), 0o600);
}

/**
 * Validate and save settings.  changes = { KEY: "value" }.
 * Secrets: empty = keep current; '__CLEAR__' removes a clearable secret.
 * Returns { ok, errors? } or { ok, changedKeys, restart:{server,webhook,dashboard} }
 */
function update(changes) {
  const errors = {};
  const clean = {};

  for (const [key, raw] of Object.entries(changes || {})) {
    const f = FIELD_MAP.get(key);
    if (!f) { errors[key] = 'Unknown setting.'; continue; }
    if (!['string', 'number', 'boolean'].includes(typeof raw)) { errors[key] = 'Invalid value.'; continue; }
    let v = String(raw).trim();

    if (f.type === 'secret') {
      if (v === '') continue;
      if (v === '__CLEAR__') {
        if (!f.clearable) errors[key] = 'This value cannot be removed.'; else clean[key] = '';
        continue;
      }
    }
    if (/[\x00-\x1F\x7F]/.test(v)) { errors[key] = 'No line breaks or control characters.'; continue; }
    if (v.length > 300) { errors[key] = 'Too long.'; continue; }
    if (/^["']|["']$/.test(v)) { errors[key] = 'Do not wrap the value in quotes.'; continue; }

    if (f.type === 'bool') v = ['true', '1', 'yes', 'on'].includes(v.toLowerCase()) ? 'true' : 'false';
    else if (v !== '' && f.validate) {
      const msg = f.validate(v);
      if (msg) { errors[key] = msg; continue; }
    }
    clean[key] = v;
  }

  const eff = (k) => {
    if (k in clean) { const f = FIELD_MAP.get(k); return clean[k] === '' && f.def !== undefined ? f.def : clean[k]; }
    return get(k);
  };
  const effBool = (k) => ['true', '1', 'yes', 'on'].includes(String(eff(k)).toLowerCase());

  const ports = [
    ['OPENWA_URL', 'the Server', () => { try { const u = new URL(eff('OPENWA_URL')); return Number(u.port) || (u.protocol === 'https:' ? 443 : 80); } catch { return 0; } }],
    ['WEBHOOK_PORT', 'the Webhook', () => (effBool('WEBHOOK_ENABLED') ? Number(eff('WEBHOOK_PORT')) : 0)],
    ['PANEL_PORT', 'the Dashboard', () => Number(eff('PANEL_PORT'))],
    ['OPENWA_DASHBOARD_PORT', "OpenWA's built-in dashboard", () => (effBool('OPENWA_DASHBOARD') ? Number(eff('OPENWA_DASHBOARD_PORT')) : 0)],
  ];
  for (let i = 0; i < ports.length; i++) {
    for (let j = i + 1; j < ports.length; j++) {
      const a = ports[i], b = ports[j];
      const pa = a[2](), pb = b[2]();
      if (pa && pa === pb) {
        if (a[0] in clean && !errors[a[0]]) errors[a[0]] = `Port ${pa} is already used by ${b[1]}.`;
        if (b[0] in clean && !errors[b[0]]) errors[b[0]] = `Port ${pb} is already used by ${a[1]}.`;
      }
    }
  }
  if (('PANEL_HOST' in clean || 'PANEL_PASSWORD' in clean) && !isLoopback(eff('PANEL_HOST')) && !(('PANEL_PASSWORD' in clean) ? clean.PANEL_PASSWORD : get('PANEL_PASSWORD'))) {
    errors['PANEL_HOST' in clean ? 'PANEL_HOST' : 'PANEL_PASSWORD'] = 'A Dashboard password is required when it listens beyond this computer.';
  }
  if (Object.keys(errors).length) return { ok: false, errors };

  const changedKeys = Object.keys(clean).filter((k) => {
    const f = FIELD_MAP.get(k);
    const want = clean[k] === '' && f.type !== 'secret' && f.def !== undefined ? String(f.def) : clean[k];
    return want !== stored(f);
  });

  if (changedKeys.length) {
    const envUpdates = {};
    let jsonChanged = false;
    for (const k of changedKeys) {
      const f = FIELD_MAP.get(k);
      if (f.type === 'secret') envUpdates[k] = clean[k];
      else {
        const s = clean[k] === '' && f.def !== undefined ? String(f.def) : clean[k];
        setPath(cfg, f.json, typed(f, s));
        jsonChanged = true;
      }
    }
    if (jsonChanged) writeConfigFile();
    if (Object.keys(envUpdates).length) { writeEnvFile(envUpdates); for (const [k, v] of Object.entries(envUpdates)) process.env[k] = v; }
  }

  const restart = { server: false, webhook: false, dashboard: false };
  for (const k of changedKeys) {
    const a = FIELD_MAP.get(k).apply || [];
    if (a.includes('server')) restart.server = true;
    if (a.includes('webhook')) restart.webhook = true;
    if (a.includes('dashboard')) restart.dashboard = true;
  }
  return { ok: true, changedKeys, restart };
}

module.exports = {
  CONFIG_FILE, load, reload, ensureFiles, ensureSecrets, get, bool, num,
  isPlaceholder, isLoopback, openwaBaseUrl, openwaPort, webhookTargetUrl, setupStatus, publicSettings, update,
};
