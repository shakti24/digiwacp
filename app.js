'use strict';
/**
 * app.js - DigiCN WACP Dashboard (the website). It also starts and supervises the Server and the Webhook.
 *
 *   Browser  <->  Dashboard (this file)  --starts-->  Server (OpenWA, port 8080)
 *                      ^                                   |
 *                      |                                   v  events
 *                      +----------- Webhook (port 2786) <--+
 *
 * Secrets live in .env, all other settings in config.json (see config.js).
 * The API key and webhook secret never reach the browser.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const flags = require('./appconfig');
const logger = require('./logger');
const syslog = require('./syslog'); // loaded first so every milestone below is recorded
const netutil = require('./netutil');
const resource = require('./resource');
const ms = (step, detail, status) => logger.milestone('app', step, detail, status);
let closing = false; // (declared up here: bye() can be called by the error handler during start-up)
// exceptions nobody caught would otherwise vanish into a closed console window: record them (admin System log)
logger.installErrorCapture({ report: (e) => syslog.add(e), fatal: () => { setTimeout(() => process.exit(1), 8000).unref(); bye(1); } });

const config = require('./config');
const outbound = require('./outbound');
config.load();
const createdFiles = config.ensureFiles();
if (createdFiles.length) config.reload();
ms('config.loaded', createdFiles.length ? 'first run: created ' + createdFiles.join(', ') : 'config.json + .env read');
const generatedSecrets = config.ensureSecrets();
ms('secrets.ready', generatedSecrets.length ? 'generated ' + generatedSecrets.join(', ') : 'already present');

const platform = require('./platform');
const phone = require('./phone');
ms('modules.loaded', 'syslog, platform, phone');
const migrated = platform.load().moved;
ms('platform.ready', `${platform.all().length} number(s)`);

const APP_NAME = 'DigiCN WACP';
const PUBLIC_DIR = path.join(__dirname, 'public');
const pending = { server: false, dashboard: false };
const bootedAt = new Date().toISOString();

// Where the Dashboard listens. The defined host/port (Settings) are only the first choice: a hosting platform's
// PORT wins, and if the machine refuses an address or port the next workable one is used (see netutil.js).
const hostPort = netutil.platformPort();
let wantHost = config.get('PANEL_HOST');
if (hostPort && config.isLoopback(wantHost) && config.get('PANEL_PASSWORD')) wantHost = 'auto'; // a platform that hands out PORT expects outside access; the password makes that safe
const panelNet = { host: wantHost, port: hostPort ? hostPort.port : config.num('PANEL_PORT'), requestedHost: wantHost, requestedPort: hostPort ? hostPort.port : config.num('PANEL_PORT'), fellBack: false, pipe: false, fromPlatform: !!hostPort };
const PANEL_HOST = panelNet.requestedHost;

if (!config.isLoopback(PANEL_HOST) && !config.get('PANEL_PASSWORD')) {
  ms('listen.resolved', `refused to listen on ${PANEL_HOST} without a password`, 'fail');
  console.error(
    `\n${APP_NAME}: refusing to listen on ${PANEL_HOST} without a password.\n` +
    'Set PANEL_PASSWORD in .env (the Dashboard can start/stop the Server and send WhatsApp messages),\n' +
    'or set "host": "127.0.0.1" under "dashboard" in config.json for this-computer-only access.\n'
  );
  process.exit(1);
}

// ------------------------------------------------------------------ helpers ----
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 100 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => {
      if (!parts.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const safeEqual = (a, b) =>
  crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());

// function authorized(req) {
//   const password = config.get('PANEL_PASSWORD'); // read per request: a changed password applies immediately
  
//   if (!password) return true;
//   const h = req.headers.authorization || '';
//   if (!h.startsWith('Basic ')) return false;
//   const [user, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
//   return safeEqual(user, config.get('PANEL_USER')) && safeEqual(rest.join(':'), password);
// }

// const crypto = require('crypto');

function encrypt(plainText) {
  if (!plainText) return '';
  // const secret = process.env.PANEL_SECRET;
  const secret = config.get('PANEL_SECRET');
  if (!secret) throw new Error('PANEL_SECRET is missing-1');

  const iv = crypto.randomBytes(16);
  const key = crypto.scryptSync(secret, 'salt', 32);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);

  const encrypted = Buffer.concat([
    cipher.update(String(plainText), 'utf8'),
    cipher.final()
  ]);

  // console.log(`${iv.toString('hex')}:${encrypted.toString('hex')}`);
  // console.log("================");
  return `${iv.toString('hex')}:${encrypted.toString('hex')}`;
}

function decrypt(encryptedText) {
  if (!encryptedText || !encryptedText.includes(':')) return encryptedText;
  
  const secret = config.get('PANEL_SECRET');
  if (!secret) throw new Error('PANEL_SECRET is missing');

  const [ivHex, dataHex] = encryptedText.split(':');
  const key = crypto.scryptSync(secret, 'salt', 32);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(ivHex, 'hex'));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final()
  ]);

  return decrypted.toString('utf8');
}

/** footer text for the pages (appconfig.js FOOTER_*): the same on the Dashboard and the client page */
function footerInfo() {
  if (!flags.FOOTER_ENABLED) return null;
  const y = new Date().getFullYear(), from = Number(flags.FOOTER_YEAR_FROM) || y;
  let version = ''; try { version = require('./package.json').version || ''; } catch { /* no package.json */ }
  return { text: String(flags.FOOTER_TEXT || ''), link: String(flags.FOOTER_LINK || ''), years: from < y ? `${from}-${y}` : String(y), version };
}

function authorized(req) {
  // (a stray encrypt(...) test call used to sit here and ran on EVERY request; to create an encrypted password, run it once in a scratch script instead)
  const rawPassword = config.get('PANEL_PASSWORD'); // read per request: a changed password applies immediately
  if (!rawPassword) return true;

  const password = decrypt(rawPassword); // decrypts if encrypted, or uses plain text as fallback

  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const [user, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  return safeEqual(user, config.get('PANEL_USER')) && safeEqual(rest.join(':'), password);
}
const actor = (req) => req.socket.remoteAddress || 'unknown';

/** the full shareable link for a number's client view, built from how this request itself reached us */
function clientUrl(req, numberId, key) {
  // exactly how the browser reached us (localhost, an IP or the domain - also behind a reverse proxy): nothing to configure
  return `${netutil.publicOrigin(req, panelNet.port)}/client?number=${encodeURIComponent(numberId)}&key=${encodeURIComponent(key)}`;
}

/** auth for the client view's own API surface (/clientapi/...): a per-number key, never the admin password */
function clientAuth(req, url) {
  const key = req.headers['x-client-key'] || url.searchParams.get('key');
  if (!key) return null;
  const hit = platform.findByClientKey(String(key));
  if (!hit) return null;
  const numberId = url.searchParams.get('number');
  if (numberId && numberId !== hit.number.id) return null; // key must match the number it's presented for
  return hit;
}

// ------------------------------------------------------------- shared state ----
function fullState(n) {
  return {
    app: APP_NAME,
    current: n.id,
    numbers: platform.list(),
    server: n.manager.snapshot(),
    queue: n.sender.queueStatus(),
    webhook: n.webhook.status(),
    dashboard: { host: panelNet.host, port: panelNet.port, definedPort: panelNet.requestedPort, portChanged: panelNet.fellBack && panelNet.port !== panelNet.requestedPort, fromPlatform: panelNet.fromPlatform, auth: !!config.get('PANEL_PASSWORD'), startedAt: bootedAt },
    features: { milestones: flags.MILESTONES_ENABLED, callerLocation: flags.LOG_CALLER_LOCATION, colors: flags.LOG_COLOR_CODING, captureErrors: flags.LOG_CAPTURE_ERRORS, clientControl: flags.CLIENT_SERVER_CONTROL_ALLOWED, logClear: flags.LOG_CLEAR_ENABLED, deletedMode: flags.DELETED_MESSAGE_MODE, footer: footerInfo() },
    setup: n.setupStatus(),
    number: phone.options(),
    logs: { retentionDays: config.num('LOG_RETENTION_DAYS') },
    pending: { ...pending },
  };
}

// -------------------------------------------------------------------- SSE ----
const clients = new Set();
const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const broadcast = (event, data) => { for (const r of clients) sse(r, event, data); };
const pushState = (n) => { if (clients.size) broadcast('state', fullState(n)); }; // nobody connected: skip building the state
const tag = (n, o) => ({ ...o, number: n.id });
const wired = new Set();
/** forward one number's live events to the browsers (every event says which number it belongs to) */
function wire(n) {
  if (wired.has(n.id)) return;
  wired.add(n.id);
  const bump = () => { n.rev = (n.rev || 0) + 1; }; // changes whenever this number's chats change: lets the client page skip needless refetches
  n.rev = 1;
  for (const ev of ['message', 'update', 'cleared', 'imported', 'revoked']) n.chats.bus.on(ev, bump);
  n.manager.bus.on('state', (s) => { if (s.phase === 'starting') pending.server = false; pushState(n); });
  n.manager.bus.on('log', (l) => broadcast('log', tag(n, l)));
  n.webhook.bus.on('status', () => pushState(n));
  n.webhook.bus.on('event', (e) => broadcast('webhook_event', tag(n, e)));
  n.activity.onEntry((e) => broadcast('activity', tag(n, e)));
  n.chats.bus.on('message', (m) => { broadcast('message', tag(n, { direction: m.direction, chatId: m.chatId, id: m.id })); if (m.direction === 'in') dispatchOutbound(n, 'message.received', { id: m.id, messageId: m.messageId || null, chatId: m.chatId, type: m.type || 'chat', message: m.message, media: m.media ? { mime: m.media.mime, size: m.media.size } : undefined, timestamp: m.timestamp }); });
  n.chats.bus.on('update', (m) => {
    broadcast('message_update', tag(n, { chatId: m.chatId, id: m.id }));
    if (m.ack !== undefined) {
      dispatchOutbound(n, 'ack.changed', { id: m.id, messageId: m.messageId || null, chatId: m.chatId, ack: m.ack, ackLabel: n.chats.ACK_LABEL[m.ack] || String(m.ack), timestamp: new Date().toISOString() });
    } else if (m.direction === 'in' && m.media && m.media.file) {
      // the picture for an earlier message.received just finished downloading - tell API clients it's now
      // fetchable at GET /v1/media/<id>, instead of leaving them to guess when to retry
      dispatchOutbound(n, 'media.ready', { id: m.id, messageId: m.messageId || null, chatId: m.chatId, mime: m.media.mime, size: m.media.size, timestamp: new Date().toISOString() });
    }
  });
  for (const ev of ['cleared', 'imported']) n.chats.bus.on(ev, (m) => broadcast('message_update', tag(n, { chatId: m.chatId, id: null, reload: true })));
  n.chats.bus.on('revoked', (m) => broadcast('message_update', tag(n, { chatId: m.chatId, id: null, reload: true })));
}

/** send one event to every outbound webhook this number has registered for it (fire-and-forget: never blocks the caller) */
function dispatchOutbound(n, event, payload) {
  for (const hook of platform.outboundList(n.id)) {
    if (!hook.enabled || !hook.events.includes(event)) continue;
    outbound.deliver(hook, n.id, event, payload, (a) => {
      syslog.add({ source: 'webhook', number: n.id, type: 'outbound.delivery', level: a.ok ? 'info' : 'error', chatId: payload.chatId,
        message: `${event} -> ${hook.label}: attempt ${a.attempt} ${a.ok ? 'delivered (HTTP ' + a.status + ')' : 'failed (' + (a.error || 'HTTP ' + a.status) + ')'}` });
    }).then((r) => platform.outboundNote(n.id, hook.id, r.ok ? 'ok' : 'failed')).catch((e) => { /* deliver() never rejects, but never let a bug here break the chat event */ syslog.add({ source: 'webhook', number: n.id, type: 'outbound.error', level: 'error', message: 'Outbound webhook bug: ' + e.message, loc: logger.errorLocation(e) }); });
  }
}
platform.all().forEach(wire);
syslog.onEntry((e) => { if (clients.size) broadcast('syslog', e); });
logger.onMilestone((m) => { if (clients.size) broadcast('milestone', m); }); // admin Dashboard only: the client view has no live channel

function handleStream(req, res, n) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2785\n\n');
  sse(res, 'state', fullState(n));
  clients.add(res);
  resource.sseOpened();
  const hb = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(hb); if (clients.delete(res)) resource.sseClosed(); });
}

// ----------------------------------------------------------------- chat view ----
function displayName(n, chatId, label) {
  const c = n.contacts.get(chatId);
  return c.name || c.pushName || label;
}

/** left-hand contact list (like WhatsApp Web) */
function chatList(n) {
  const { chats, contacts } = n;
  const o = phone.options();
  const by = new Map();
  for (const m of chats.list()) {
    if (!m.chatId) continue;
    let c = by.get(m.chatId);
    if (!c) { c = { chatId: m.chatId, count: 0, unread: 0, lastReadTs: contacts.get(m.chatId).lastRead || '' }; by.set(m.chatId, c); }
    c.count++;
    if (m.direction === 'in' && m.timestamp > c.lastReadTs) c.unread++;
    c.last = m;
  }
  return [...by.values()].map((c) => {
    const ct = phone.contactOf(c.chatId, o);
    const m = c.last;
    return {
      chatId: c.chatId, key: ct.key, label: ct.label, name: displayName(n, c.chatId, ct.label), customName: contacts.get(c.chatId).name || '',
      canReply: ct.canReply, isGroup: ct.group, count: c.count, unread: c.unread,
      last: { text: m.deleted ? '🚫 This message was deleted' : ((m.type === 'image' ? '📷 ' + (m.message || 'Photo') : m.type && m.type !== 'chat' ? '[' + m.type + '] ' + (m.message || '') : m.message) || '').slice(0, 90), ts: m.timestamp, direction: m.direction, ack: m.ack, failed: m.direction === 'out' && m.ack === -1 },
    };
  }).sort((a, b) => (a.last.ts < b.last.ts ? 1 : -1));
}

const CHAT_ID_RE = /^[\w.-]+@(c|g)\.us$/;
const MAX_EXPORT = 5000;

/** downloadable chat log: every message with its API/webhook trail (the file can be loaded back later) */
function chatExport(n, chatId) {
  const d = chatDetail(n, chatId);
  const msgs = n.chats.forChat(chatId, MAX_EXPORT);
  return {
    app: APP_NAME, kind: 'chat-log', version: 1, exportedAt: new Date().toISOString(),
    chat: { chatId, name: d.name, number: d.label, isGroup: d.isGroup },
    messages: msgs.map((m) => ({ id: m.id, direction: m.direction, timestamp: m.timestamp, type: m.type, media: m.media && { mime: m.media.mime, size: m.media.size }, message: m.message, ack: m.ack, status: m.status, source: m.source,
      messageId: m.messageId, sender: m.sender, error: m.error, httpStatus: m.httpStatus, request: m.request && { url: String(m.request.url).replace(/^https?:\/\/[^/]+/, ''), body: m.request.body }, response: m.response, timeline: m.timeline })),
  };
}

function chatExportText(exp) {
  const ACK = { '-1': '✗ failed', 0: '… pending', 1: '✓ sent', 2: '✓✓ delivered', 3: '✓✓ read', 4: '✓✓ played' };
  const lines = [`Chat with ${exp.chat.name} (${exp.chat.number}) - exported ${exp.exportedAt}`, ''];
  for (const m of exp.messages) {
    const when = m.timestamp.replace('T', ' ').slice(0, 19);
    lines.push(`[${when}] ${m.direction === 'out' ? 'You' : exp.chat.name}: ${m.message}${m.direction === 'out' ? '  ' + (ACK[m.ack] || '') : ''}`);
  }
  return lines.join('\n') + '\n';
}

function chatDetail(n, chatId) {
  const { chats, contacts } = n;
  const ct = phone.contactOf(chatId);
  return {
    chatId, label: ct.label, key: ct.key, name: displayName(n, chatId, ct.label), customName: contacts.get(chatId).name || '',
    canReply: ct.canReply, isGroup: ct.group, messages: chats.forChat(chatId, 400),
  };
}

// ------------------------------------------------------------------ routes ----
async function applySettingsChange(result, by) {
  const notes = [];
  const nums = platform.all();
  const keys = result.changedKeys;
  if (!keys.length) return notes;
  platform.get('main').activity.add('settings_changed', `Settings changed: ${keys.join(', ')}`, { by });

  if (result.restart.webhook) {
    for (const n of nums) {
      if (config.bool('WEBHOOK_ENABLED')) {
        const r = await n.webhook.restart(by);
        notes.push(r.ok ? `Webhook${nums.length > 1 ? ' (' + n.label + ')' : ''} restarted with the new settings.` : `Webhook (${n.label}) could not start: ` + r.error);
      } else { await n.webhook.stop(by); notes.push(`Webhook${nums.length > 1 ? ' (' + n.label + ')' : ''} stopped (turned off).`); }
    }
  }
  if (result.restart.server && nums.some((n) => n.manager.snapshot().managed || n.manager.snapshot().reachable)) {
    pending.server = true;
    notes.push('Restart the Server to apply the new settings.');
  }
  if (result.restart.dashboard) { pending.dashboard = true; notes.push('Close and start the Dashboard again to use the new address/port.'); }
  if (keys.includes('PANEL_PASSWORD') || keys.includes('PANEL_USER')) notes.push('Dashboard login changed - your browser will ask you to sign in again.');
  if (keys.some((k) => /RETENTION|HISTORY_DAYS/.test(k))) { pruneAll(); }
  if (keys.includes('OPENWA_API_KEY')) notes.push('The master key changed: restart every Server so the numbers pick up their new keys.');
  return notes;
}

/**
 * The public API: other systems send through a number with their own API key (header X-Api-Key), issued
 * from the Dashboard's number dialog. A key identifies its number by itself, so there is no ?number= here.
 */
async function v1(req, res, url) {
  const key = req.headers['x-api-key'];
  if (!key) return sendJson(res, 401, { ok: false, error: 'Missing X-Api-Key header.' });
  const hit = platform.findByApiKey(String(key));
  if (!hit) return sendJson(res, 401, { ok: false, error: 'Invalid or revoked API key.' });
  const n = hit.number;
  const { pathname } = url, method = req.method;
  const is = (m, p) => method === m && pathname === p;

  if (is('GET', '/v1/me')) return sendJson(res, 200, { number: n.id, label: n.label, keyLabel: hit.keyLabel, status: n.manager.snapshot().phase });
  if (is('POST', '/v1/messages/send')) {
    const b = await readBody(req, 12 * 1024 * 1024);
    const r = await sendOne(n, b, `api:${hit.keyLabel}`);
    return sendJson(res, r.status, r.body);
  }
  // GET /v1/media/<id> - fetch the actual picture bytes for an incoming message.received event's "id" field.
  // The webhook payload only ever carries mime/size (never the bytes, to keep deliveries small and fast) -
  // an API client that wants the real picture calls this right after, same id, same API key.
  { const [mid] = (/^\/v1\/media\/([\w-]+)$/.exec(pathname) || []).slice(1);
    if (mid && method === 'GET') {
      const rec = n.chats.getById(mid);
      if (!rec) return sendJson(res, 404, { ok: false, error: 'No message with that id.' });
      if (!rec.media || !rec.media.file) return sendJson(res, 404, { ok: false, error: 'No picture is stored for this message (it may still be downloading, may have failed, or this message has no picture).' });
      const file = n.media.filePath(rec.media.file);
      if (!file || !fs.existsSync(file)) return sendJson(res, 404, { ok: false, error: 'Picture file is missing on the server.' });
      res.writeHead(200, { 'Content-Type': n.media.mimeOf(rec.media.file), 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      return void fs.createReadStream(file).pipe(res);
    }
  }
  return sendJson(res, 404, { ok: false, error: 'Unknown route. See SYNOPSIS.md for the public API.' });
}

/**
 * The client view's own API surface (/clientapi/...): authenticated by a per-number key
 * (header X-Client-Key, or ?key= for the page's own fetches/image tags), never the admin
 * Basic-Auth password - so one client can never reach another number's data, and can never
 * reach anything admin-only (Settings, Terminal, Webhook management, other numbers' logs).
 * No SSE here on purpose: the page polls, same as a public-API consumer would, so there is
 * no shared live-event channel that could accidentally carry another number's data across.
 */
/** admin-only details (file:line, stack traces, milestones) never reach the client view */
const clientSafe = (e) => { const { loc, ...rest } = e; if (rest.source === 'exception' || rest.source === 'milestone') delete rest.data; return rest; };

/** what the client's Start/Stop/Restart buttons may do right now (same rules as the admin Dashboard buttons) */
function serverControlState(n, access, snap) {
  const enabled = !!access.allowServerControl;
  const running = snap.managed && !['stopped', 'crashed'].includes(snap.phase);
  const external = snap.reachable && !snap.managed;
  const busy = ['starting', 'stopping'].includes(snap.phase);
  return {
    enabled,
    canStart: enabled && !running && !external && snap.phase !== 'stopping' && n.setupStatus().ready,
    canStop: enabled && snap.managed && snap.phase !== 'stopping',
    canRestart: enabled && snap.managed && !busy,
    external,
  };
}

async function clientApi(req, res, url) {
  const hit = clientAuth(req, url);
  if (!hit) return sendJson(res, 401, { ok: false, error: 'This link is invalid or has been revoked. Ask whoever gave it to you for a new one.' });
  resource.touch(); // a client page is open: keep the background checks lively
  const n = hit.number, access = hit.access;
  const { pathname } = url, method = req.method;
  const is = (m, p) => method === m && pathname === p;
  const q = (k) => url.searchParams.get(k) || '';

  if (is('GET', '/clientapi/state')) {
    const snap = n.manager.snapshot();
    return sendJson(res, 200, {
      ok: true,
      number: { id: n.id, label: n.label },
      phase: snap.phase,
      qr: snap.phase === 'waiting_qr' ? n.manager.getQr() : null,
      rev: n.rev || 0, // the page re-reads chats only when this changes
      control: serverControlState(n, access, snap),
      dedicated: n.dedicatedNumber() ? { number: n.dedicatedNumber(), linked: snap.linkedNumber || null, ok: snap.numberCheck ? snap.numberCheck.ok : null } : null, // the page shows "locked to +91..."
      deletedMode: flags.DELETED_MESSAGE_MODE,
      footer: footerInfo(),
      error: snap.numberCheck && snap.numberCheck.ok === false ? snap.lastError : null,
      access: { appLog: !!access.appLog, systemLog: !!access.systemLog, allowServerControl: !!access.allowServerControl },
    });
  }
  if (is('GET', '/clientapi/chats')) return sendJson(res, 200, { chats: chatList(n), number: phone.options() });
  if (is('GET', '/clientapi/number')) return sendJson(res, 200, phone.preview(q('to'))); // same India-only/International rule as the admin dashboard, from Settings
  if (is('GET', '/clientapi/chat')) {
    const id = q('chatId');
    return id ? sendJson(res, 200, chatDetail(n, id)) : sendJson(res, 400, { error: 'chatId is required' });
  }
  if (is('POST', '/clientapi/chat/read')) {
    const b = await readBody(req);
    if (b.chatId) n.contacts.markRead(String(b.chatId));
    return sendJson(res, 200, { ok: true });
  }
  if (is('POST', '/clientapi/send')) {
    const r = await sendOne(n, await readBody(req, 12 * 1024 * 1024), `client:${n.id}`);
    return sendJson(res, r.status, r.body);
  }
  // ---- server control (start/stop/restart their own WhatsApp session) - off unless the admin
  // has explicitly turned it on for this number, since it can log the session out
  if (pathname === '/clientapi/server/start' || pathname === '/clientapi/server/stop' || pathname === '/clientapi/server/restart') {
    if (method !== 'POST') return sendJson(res, 404, { error: 'Not found' });
    if (!access.allowServerControl) return sendJson(res, 403, { error: 'Starting/stopping the server is not enabled on this client view.' });
    const who = `client:${n.id}`;
    const r = pathname.endsWith('start') ? await n.manager.start(who) : pathname.endsWith('stop') ? await n.manager.stop(who) : await n.manager.restart(who);
    if (r && r.needsSetup) r.error = 'Setup is not finished yet. Please contact your administrator.'; // a client has no Settings tab
    return sendJson(res, 200, r);
  }
  // ---- clear chat history - scoped to this number only, same as everything else here
  if (is('POST', '/clientapi/chat/clear')) {
    const b = await readBody(req);
    if (!CHAT_ID_RE.test(String(b.chatId || ''))) return sendJson(res, 400, { error: 'Invalid chat' });
    const removed = n.chats.clearChat(String(b.chatId));
    n.media.prune(n.chats.mediaFiles());
    n.activity.add('action', `Chat with ${String(b.chatId).replace(/@.*/, '')} cleared (${removed} messages)`, { by: `client:${n.id}` });
    return sendJson(res, 200, { ok: true, removed });
  }
  if (is('DELETE', '/clientapi/chats')) {
    n.chats.clear();
    n.media.prune(n.chats.mediaFiles());
    n.activity.add('action', 'Chat history cleared (by client)', { by: `client:${n.id}` });
    return sendJson(res, 200, { ok: true });
  }
  { const [name] = (/^\/clientapi\/media\/([\w.]+)$/.exec(pathname) || []).slice(1);
    if (name && method === 'GET') {
      const file = n.media.filePath(name);
      if (!file || !fs.existsSync(file)) return sendJson(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': n.media.mimeOf(name), 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Content-Disposition': 'inline' });
      return fs.createReadStream(file).pipe(res);
    } }
  if (is('GET', '/clientapi/activity')) {
    if (!access.appLog) return sendJson(res, 403, { error: 'App log is not shared on this client view.' });
    return sendJson(res, 200, { entries: n.activity.list({ limit: Number(q('limit')) || 200, type: q('type') || undefined }).map(clientSafe) });
  }
  if (is('GET', '/clientapi/syslog')) {
    if (!access.systemLog) return sendJson(res, 403, { error: 'System log is not shared on this client view.' });
    const src = ['milestone', 'exception'].includes(q('source')) ? undefined : q('source') || undefined; // admin-only kinds
    return sendJson(res, 200, { entries: syslog.list({ limit: Number(q('limit')) || 300, number: n.id, source: src, level: q('level') || undefined, q: q('q') }).filter((e) => e.source !== 'exception').map(clientSafe) });
  }
  // read-only: a client can see their own integration details (useful if they run their own
  // webhook consumer), but cannot create, edit or revoke anything from here
  if (is('GET', '/clientapi/webhooks')) return sendJson(res, 200, { hooks: platform.outboundList(n.id) });
  if (is('GET', '/clientapi/apikeys')) return sendJson(res, 200, { keys: platform.apiKeyList(n.id) }); // labels/metadata only - a raw key is never shown again after creation, even here

  return sendJson(res, 404, { ok: false, error: 'Unknown route.' });
}

/** shared by the Dashboard's /api/send and the public /v1/messages/send: send through one number, log it, store it */
async function sendOne(n, b, who) {
  const { manager, sender, chats, activity } = n;
  const phase = manager.snapshot().phase;
  if (phase !== 'ready') return { status: 409, body: { ok: false, error: `WhatsApp is not ready (status: ${phase}). Start the Server and scan the QR code first.` } };
  const isImage = !!b.image;
  const result = isImage
    ? await sender.sendImage({ to: b.to, file: b.image && b.image.dataUrl, filename: b.image && b.image.filename, caption: b.message })
    : await sender.sendMessage({ to: b.to, message: b.message });
  if (result.chatId) chats.addOutgoing(result); // failed sends with a valid number stay visible in that chat
  activity.add('send', `${result.ok ? 'Sent' : 'Failed'} ${isImage ? 'picture' : 'message'} to ${result.chatId || result.to}${result.ok ? '' : ': ' + result.error}`, { level: result.ok ? 'info' : 'error', by: who });
  return { status: result.ok ? 200 : result.errorCode === 'QUEUE_FULL' ? 429 : 502, body: { ...result, chatId: result.chatId } };
}

async function api(req, res, url) {
  resource.touch();
  const { pathname } = url;
  const method = req.method;
  const who = actor(req);
  const is = (m, p) => method === m && pathname === p;
  const q = (k) => url.searchParams.get(k) || '';

  // ---- numbers (businesses own numbers; every other route below works on ONE number: ?number=<id>, default "main")
  if (is('GET', '/api/numbers')) return sendJson(res, 200, { numbers: platform.list(), businesses: platform.businesses() });
  if (is('POST', '/api/numbers')) {
    const b = await readBody(req);
    const r = platform.add({ id: b.id, label: b.label, businessId: b.businessId, dedicatedNumber: b.dedicatedNumber });
    if (!r.ok) return sendJson(res, 400, r);
    const n = platform.get(r.number.id);
    wire(n);
    n.manager.init();
    n.activity.add('action', `Number "${n.label}" added`, { by: who });
    if (config.bool('WEBHOOK_ENABLED') && n.setupStatus().ready) await n.webhook.start('dashboard');
    broadcast('numbers', { numbers: platform.list() });
    return sendJson(res, 200, r);
  }
  if (is('POST', '/api/numbers/dedicated')) { // who may be linked to this connection: '' = any WhatsApp number, or one dedicated number
    const b = await readBody(req);
    const r = platform.setDedicated(String(b.id || ''), b.number);
    if (r.ok) {
      const nn = platform.get(String(b.id || ''));
      if (nn) nn.activity.add('action', r.dedicatedNumber ? `Connection limited to WhatsApp number +${r.dedicatedNumber}` : 'Connection can use any WhatsApp number', { by: who });
      broadcast('numbers', { numbers: platform.list() });
    }
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (is('POST', '/api/numbers/rename')) {
    const b = await readBody(req);
    const r = platform.rename(String(b.id || ''), b.label);
    if (r.ok) broadcast('numbers', { numbers: platform.list() });
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (is('DELETE', '/api/numbers')) {
    const r = await platform.remove(q('id'));
    if (r.ok) broadcast('numbers', { numbers: platform.list() });
    syslog.add({ source: 'system', type: 'number_removed', message: `Number "${q('id')}" removed by ${who}` });
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  // ---- API keys (for the public API, /v1/...) and outbound webhooks - both scoped to one number by ?id=
  if (is('GET', '/api/numbers/keys')) return sendJson(res, 200, { keys: platform.apiKeyList(q('id')) });
  if (is('POST', '/api/numbers/keys')) {
    const b = await readBody(req);
    const r = platform.apiKeyAdd(String(b.id || ''), b.label);
    if (r.ok) { const nn = platform.get(b.id); if (nn) nn.activity.add('action', `API key "${r.meta.label}" created`, { by: who }); }
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (is('DELETE', '/api/numbers/keys')) {
    const before = platform.apiKeyList(q('id')).find((k) => k.id === q('keyId'));
    const r = platform.apiKeyRevoke(q('id'), q('keyId'));
    // the key is removed from the live list straight away (never shown again, including in the
    // client view) - this activity-log line is the only record kept of what was deleted and when
    if (r.ok) { const nn = platform.get(q('id')); if (nn) nn.activity.add('action', `API key "${before ? before.label : q('keyId')}" revoked`, { by: who }); }
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (is('GET', '/api/numbers/outbound')) return sendJson(res, 200, { hooks: platform.outboundList(q('id')), events: platform.OUTBOUND_EVENTS });
  if (is('POST', '/api/numbers/outbound')) {
    const b = await readBody(req);
    const r = platform.outboundAdd(String(b.id || ''), { url: b.url, label: b.label, events: b.events });
    if (r.ok) { const nn = platform.get(b.id); if (nn) nn.activity.add('action', `Outbound webhook added: ${r.hook.label}`, { by: who }); }
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (is('DELETE', '/api/numbers/outbound')) {
    const before = platform.outboundList(q('id')).find((h) => h.id === q('hookId'));
    const r = platform.outboundRemove(q('id'), q('hookId'));
    // same as API keys above: removed from the live list (and the client view) immediately -
    // this is the only trace kept of which webhook was removed, and its URL
    if (r.ok) { const nn = platform.get(q('id')); if (nn) nn.activity.add('action', `Outbound webhook removed: ${before ? (before.label + ' (' + before.url + ')') : q('hookId')}`, { by: who }); }
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  // ---- open-wa licence key (one per number, bought separately from openwa.dev; never echoed back)
  if (is('GET', '/api/numbers/license')) return sendJson(res, 200, platform.licenseInfo(q('id')));
  if (is('POST', '/api/numbers/license')) {
    const b = await readBody(req);
    const r = platform.licenseSet(String(b.id || ''), b.licenseKey);
    if (r.ok) { const nn = platform.get(b.id); if (nn) nn.activity.add('action', r.configured ? 'Licence key saved' : 'Licence key cleared', { by: who }); }
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  // ---- client view access (a restricted Dashboard+Chat link for this number's own client, see clientApi())
  if (is('GET', '/api/numbers/client')) {
    const access = platform.clientAccessGet(q('id'));
    return sendJson(res, 200, { access: access && { ...access, url: clientUrl(req, q('id'), access.key) } });
  }
  if (is('POST', '/api/numbers/client')) {
    const b = await readBody(req);
    const id = String(b.id || '');
    const r = platform.clientAccessGenerate(id);
    if (!r.ok) return sendJson(res, 400, r);
    const nn = platform.get(id);
    if (nn) nn.activity.add('action', 'Client view link generated (any previous link for this number stops working)', { by: who });
    return sendJson(res, 200, { ok: true, access: r.access, url: clientUrl(req, id, r.access.key) });
  }
  if (is('POST', '/api/numbers/client/flags')) {
    const b = await readBody(req);
    const r = platform.clientAccessSetFlags(String(b.id || ''), { appLog: b.appLog, systemLog: b.systemLog, allowServerControl: b.allowServerControl });
    return sendJson(res, r.ok ? 200 : 400, r);
  }
  if (is('DELETE', '/api/numbers/client')) {
    const r = platform.clientAccessRevoke(q('id'));
    if (r.ok) { const nn = platform.get(q('id')); if (nn) nn.activity.add('action', 'Client view link revoked', { by: who }); }
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  const n = platform.get(q('number') || 'main');
  if (!n) return sendJson(res, 404, { error: 'Unknown number' });
  const { manager, webhook, chats, contacts, activity, media, sender } = n;

  if (is('GET', '/api/state') || is('GET', '/api/status')) return sendJson(res, 200, fullState(n));
  if (is('GET', '/api/stream')) return handleStream(req, res, n);
  if (is('GET', '/api/qr')) return sendJson(res, 200, manager.getQr());
  if (is('GET', '/api/logs')) return sendJson(res, 200, { lines: manager.getLogs(Number(q('limit')) || 300) });
  // Clear the Terminal (always only in memory) and, with ?files=1, also the log FILES on disk so they stop growing:
  // this number's App log + Webhook event log, and the System log (one file shared by every number).
  if (is('DELETE', '/api/logs')) {
    if (!flags.LOG_CLEAR_ENABLED) return sendJson(res, 403, { error: 'Clearing logs is switched off (LOG_CLEAR_ENABLED in appconfig.js).' });
    const lines = manager.clearLogs();
    let freedBytes = 0;
    if (q('files') === '1') {
      const sizeOf = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
      const paths = [syslog.file, activity.file, webhook.eventsFile].filter(Boolean);
      const before = paths.reduce((a, f) => a + sizeOf(f), 0);
      syslog.clear(); webhook.clearEvents(); activity.clear(who);
      freedBytes = Math.max(0, before - paths.reduce((a, f) => a + sizeOf(f), 0));
      syslog.add({ source: 'system', number: n.id, type: 'log_cleared', message: `Saved logs cleared by ${who} (${Math.round(freedBytes / 1024)} KB freed)` });
    }
    broadcast('log_cleared', tag(n, { files: q('files') === '1' }));
    activity.add('action', q('files') === '1' ? `Terminal and saved logs cleared (${Math.round(freedBytes / 1024)} KB freed)` : 'Terminal cleared', { by: who });
    return sendJson(res, 200, { ok: true, lines, freedBytes, files: q('files') === '1' });
  }
  // ---- Milestones (admin only): how far app.js / platform.js / manager.js / wa.config.mjs have got
  if (is('GET', '/api/milestones')) {
    if (!flags.MILESTONES_ENABLED) return sendJson(res, 200, { enabled: false, board: [], timeline: [] });
    const timeline = syslog.list({ limit: 600, source: 'milestone' }).filter((e) => e.number === n.id || /^(app|platform)\./.test(e.type)).slice(0, Number(q('limit')) || 200);
    return sendJson(res, 200, { enabled: true, board: logger.snapshot(n.id), timeline });
  }

  // ---- Server
  if (is('POST', '/api/start')) return sendJson(res, 200, await manager.start(who));
  if (is('POST', '/api/stop')) return sendJson(res, 200, await manager.stop(who));
  if (is('POST', '/api/restart')) return sendJson(res, 200, await manager.restart(who));
  if (is('POST', '/api/reset-session')) {
    const body = await readBody(req);
    return sendJson(res, 200, await manager.resetSession(who, body.startAfter !== false));
  }

  // ---- Webhook
  if (is('GET', '/api/webhook')) return sendJson(res, 200, webhook.status());
  if (is('GET', '/api/webhook/events')) return sendJson(res, 200, { events: webhook.listEvents({ limit: Number(q('limit')) || 100, event: q('event') || undefined }) });
  if (is('DELETE', '/api/webhook/events')) { webhook.clearEvents(); activity.add('action', 'Webhook event history cleared', { by: who }); return sendJson(res, 200, { ok: true }); }
  if (is('POST', '/api/webhook/restart')) return sendJson(res, 200, await webhook.restart(who));
  if (is('POST', '/api/webhook/stop')) { await webhook.stop(who); return sendJson(res, 200, { ok: true }); }
  if (is('POST', '/api/webhook/start')) return sendJson(res, 200, await webhook.start(who));
  if (is('POST', '/api/webhook/test')) return sendJson(res, 200, await webhook.selfTest());

  // ---- Settings
  if (is('GET', '/api/settings')) return sendJson(res, 200, config.publicSettings());
  if (is('POST', '/api/settings')) {
    const body = await readBody(req);
    const result = config.update(body.changes);
    if (!result.ok) return sendJson(res, 400, result);
    const notes = await applySettingsChange(result, who);
    platform.all().forEach(pushState);
    return sendJson(res, 200, { ok: true, changedKeys: result.changedKeys, restart: result.restart, notes, settings: config.publicSettings() });
  }

  // ---- App log + System log
  if (is('GET', '/api/activity')) return sendJson(res, 200, { entries: activity.list({ limit: Number(q('limit')) || 200, type: q('type') || undefined }) });
  if (is('DELETE', '/api/activity')) { activity.clear(who); return sendJson(res, 200, { ok: true }); }
  if (is('GET', '/api/syslog')) {
    return sendJson(res, 200, { entries: syslog.list({ limit: Number(q('limit')) || 300, number: q('number') || 'main', source: q('source') || undefined, level: q('level') || undefined, q: q('q') }), retentionDays: config.num('LOG_RETENTION_DAYS') });
  }
  if (is('DELETE', '/api/syslog')) { syslog.clear(); syslog.add({ source: 'system', type: 'log_cleared', message: 'System log cleared by ' + who }); return sendJson(res, 200, { ok: true }); }

  // ---- Chat
  if (is('GET', '/api/number')) return sendJson(res, 200, phone.preview(q('to')));
  if (is('GET', '/api/chats')) return sendJson(res, 200, { chats: chatList(n), number: phone.options() });
  if (is('GET', '/api/chat')) { const id = q('chatId'); return id ? sendJson(res, 200, chatDetail(n, id)) : sendJson(res, 400, { error: 'chatId is required' }); }
  if (is('POST', '/api/chat/read')) { const b = await readBody(req); if (b.chatId) contacts.markRead(String(b.chatId)); return sendJson(res, 200, { ok: true }); }
  if (is('POST', '/api/contacts')) {
    const b = await readBody(req);
    if (!b.chatId || !/^[\w.-]+@(c|g)\.us$/.test(String(b.chatId))) return sendJson(res, 400, { error: 'Invalid chat' });
    contacts.setName(String(b.chatId), b.name);
    return sendJson(res, 200, { ok: true });
  }
  if (is('POST', '/api/send')) {
    const r = await sendOne(n, await readBody(req, 12 * 1024 * 1024), who);
    return sendJson(res, r.status, r.body);
  }
  { const [name] = (/^\/api\/media\/([\w.]+)$/.exec(pathname) || []).slice(1);
    if (name && method === 'GET') {
      const file = media.filePath(name);
      if (!file || !fs.existsSync(file)) return sendJson(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': media.mimeOf(name), 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Content-Disposition': 'inline' });
      return fs.createReadStream(file).pipe(res);
    } }
  if (is('GET', '/api/chat/export')) {
    const id = q('chatId');
    if (!CHAT_ID_RE.test(id)) return sendJson(res, 400, { error: 'Invalid chat' });
    const exp = chatExport(n, id);
    const text = q('format') === 'txt';
    const name = `chat-${id.replace(/@.*/, '')}-${new Date().toISOString().slice(0, 10)}.${text ? 'txt' : 'json'}`;
    activity.add('action', `Chat log of ${id.replace(/@.*/, '')} downloaded (${exp.messages.length} messages)`, { by: who });
    res.writeHead(200, { 'Content-Type': text ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
    return res.end(text ? chatExportText(exp) : JSON.stringify(exp, null, 2));
  }
  if (is('POST', '/api/chat/import')) {
    const b = await readBody(req, 8 * 1024 * 1024);
    const d = b.data;
    if (!d || d.kind !== 'chat-log' || !Array.isArray(d.messages)) return sendJson(res, 400, { error: 'This is not a DigiCN WACP chat log file.' });
    const target = String(b.chatId || (d.chat && d.chat.chatId) || '');
    if (!CHAT_ID_RE.test(target)) return sendJson(res, 400, { error: 'The file does not say which chat it belongs to.' });
    if (d.messages.length > MAX_EXPORT) return sendJson(res, 413, { error: `A chat log can hold at most ${MAX_EXPORT} messages.` });
    const r = chats.importMessages(target, d.messages);
    activity.add('action', `Chat log loaded into ${target.replace(/@.*/, '')}: ${r.added} added, ${r.skipped} skipped`, { by: who });
    return sendJson(res, 200, { ok: true, chatId: target, ...r });
  }
  if (is('POST', '/api/chat/clear')) {
    const b = await readBody(req);
    if (!CHAT_ID_RE.test(String(b.chatId || ''))) return sendJson(res, 400, { error: 'Invalid chat' });
    const n = chats.clearChat(String(b.chatId));
    media.prune(chats.mediaFiles());
    activity.add('action', `Chat with ${String(b.chatId).replace(/@.*/, '')} cleared (${n} messages)`, { by: who });
    return sendJson(res, 200, { ok: true, removed: n });
  }
  if (is('DELETE', '/api/chats')) { chats.clear(); media.prune(chats.mediaFiles()); activity.add('action', 'Chat history cleared', { by: who }); return sendJson(res, 200, { ok: true }); }

  return sendJson(res, 404, { error: 'Not found' });
}

function serveStatic(req, res, pathname) {
  // "/" is the harmless default now: the restricted client-view shell, not the admin dashboard.
  // The full-control page moved to /admin (still Basic-Auth gated, like /index.html still is).
  let rel = pathname;
  if (pathname === '/' || pathname === '/client') rel = '/client.html';
  else if (pathname === '/admin') rel = '/index.html';
  let file;
  try { file = path.resolve(PUBLIC_DIR, '.' + decodeURIComponent(rel)); } catch { res.writeHead(400); return res.end('Bad request'); }
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    // only when a reverse proxy does NOT strip its path prefix (appconfig.js BASE_PATH)
    if (flags.BASE_PATH && (req.url === flags.BASE_PATH || req.url.startsWith(flags.BASE_PATH + '/') || req.url.startsWith(flags.BASE_PATH + '?'))) req.url = req.url.slice(flags.BASE_PATH.length) || '/';
    const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));

    // the public API (/v1/...) has its own authentication (an API key, checked inside v1()), not the
    // Dashboard password, and is meant to be called from other servers, so it skips the browser CSRF check too
    if (url.pathname.startsWith('/v1/')) return await v1(req, res, url);

    // the client view (/clientapi/... and its own page) has its own authentication too - a per-number
    // key, never the admin password - so a client is never asked for (and can never provide) Basic Auth
    if (url.pathname.startsWith('/clientapi/')) return await clientApi(req, res, url);
    if (url.pathname === '/' || url.pathname === '/client' || url.pathname === '/client.html') {
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, '/client.html');
      res.writeHead(405); return res.end();
    }

    if (!authorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': `Basic realm="${APP_NAME} Dashboard", charset="UTF-8"` });
      return res.end('Authentication required');
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') { // block cross-site requests that change state
      const origin = req.headers.origin;
      if (origin) {
        let ok = false;
        try {
          const oh = new URL(origin).host;
          const fwd = flags.TRUST_PROXY ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim() : '';
          ok = oh === req.headers.host || (!!fwd && oh === fwd); // behind a proxy the browser's address is in X-Forwarded-Host
        } catch { /* bad origin */ }
        if (!ok) return sendJson(res, 403, { error: 'Cross-origin request blocked' });
      }
    }

    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url.pathname);
    res.writeHead(405); res.end();
  } catch (err) {
    if (flags.LOG_CAPTURE_ERRORS) {
      const status = err.status || 500; // 4xx = the caller sent something wrong (warning), 5xx = our bug (error)
      let where = req.url; try { where = new URL(req.url, 'http://x').pathname; } catch { /* keep raw */ }
      syslog.add({ source: status >= 500 ? 'exception' : 'system', type: status >= 500 ? 'request_error' : 'request_rejected', level: status >= 500 ? 'error' : 'warn', message: `${req.method} ${where} -> ${status}: ${err.message}`, loc: logger.errorLocation(err), data: status >= 500 ? { stack: String(err.stack || '').split('\n').slice(0, 10) } : undefined });
    }
    if (res.headersSent) return res.end();
    sendJson(res, err.status || 500, { error: err.message || 'Server error' });
  }
});
ms('http.created', 'request handler attached');

function openBrowser(url) {
  try {
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
  } catch { /* best effort */ }
}

function pruneAll() {
  try { syslog.prune(); for (const n of platform.all()) { n.activity.prune(); n.webhook.prune(); n.chats.prune(); n.media.prune(n.chats.mediaFiles()); } } catch (e) { console.error('Log clean-up failed: ' + e.message); }
}

/** non-internal IPv4 addresses, to print where other devices can reach the Dashboard when it listens on all addresses */
function lanAddresses() {
  try {
    return Object.values(require('os').networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  } catch { return []; }
}

async function onListening() {
  const shown = panelNet.pipe ? `pipe ${panelNet.port}` : `http://${netutil.displayHost(panelNet.host)}:${panelNet.port}`;
  const line = (a, b) => console.log(`  ${a.padEnd(10)} ${b}`);
  console.log(`\n${APP_NAME}`);
  line('Dashboard', shown);
  if (!panelNet.pipe && netutil.isWildcard(panelNet.host)) for (const ip of lanAddresses()) line('', `http://${ip}:${panelNet.port}   (other devices)`);
  if (panelNet.fellBack) line('Note', `defined ${panelNet.requestedHost}:${panelNet.requestedPort} was refused by this machine - using ${panelNet.host}:${panelNet.port}`);
  for (const n of platform.all()) {
    line('Number', `${n.id}: Server ${n.baseUrl} (session "${n.sessionId}"), Webhook ${n.webhook.status().listenUrl} (${config.bool('WEBHOOK_ENABLED') ? 'on' : 'off'})`);
  }
  line('Login', config.get('PANEL_PASSWORD') ? `user "${config.get('PANEL_USER')}" + password` : 'none (this computer only)');
  line('Logs', `System log kept ${config.num('LOG_RETENTION_DAYS')} days`);
  if (createdFiles.length) console.log(`\n  First run: created ${createdFiles.join(' and ')}.`);
  if (migrated.length) console.log(`  Upgrade: moved ${migrated.join(', ')} into data/sessions/main/ (number "main").`);
  if (generatedSecrets.length) console.log(`  Generated secure keys in .env: ${generatedSecrets.join(', ')} (change them any time in Settings).`);

  const setup = config.setupStatus();
  if (!setup.ready) console.log(`\n  Setup needed: ${setup.missing.map((m) => m.label).join(', ')} - open the Dashboard, go to Settings.`);

  syslog.start();
  pruneAll();
  setInterval(pruneAll, 3600 * 1000).unref(); // the one hourly clean-up (System log included)
  const main = platform.get('main');
  platform.all().forEach((n) => n.manager.init());
  ms('numbers.initialised', platform.all().map((n) => n.id).join(', '));
  main.activity.add('panel_start', `${APP_NAME} Dashboard started on ${panelNet.pipe ? 'pipe ' + panelNet.port : panelNet.host + ':' + panelNet.port}`);
  if (createdFiles.length || generatedSecrets.length) {
    main.activity.add('settings_changed', `First run: created ${createdFiles.join(', ') || 'nothing'}; generated keys: ${generatedSecrets.join(', ') || 'none'}`, { by: 'setup' });
  }

  let hooksOk = true;
  for (const n of platform.all()) {
    if (config.bool('WEBHOOK_ENABLED') && n.setupStatus().ready) {
      const r = await n.webhook.start('dashboard');
      if (!r.ok) { hooksOk = false; console.log(`  Webhook (${n.id}): ` + r.error); }
    }
    if (n === platform.all()[0]) ms('webhook.started', config.bool('WEBHOOK_ENABLED') ? (hooksOk ? 'listening' : 'could not start') : 'turned off in Settings', hooksOk ? 'ok' : 'fail');
    if (config.bool('OPENWA_AUTOSTART') && n.setupStatus().ready) {
      const r = await n.manager.start('autostart');
      console.log(r.ok ? `\n  Starting the Server for "${n.id}" (first start can take a minute)...` : `\n  Server (${n.id}): ` + r.error);
    }
  }
  ms('autostart.done', config.bool('OPENWA_AUTOSTART') ? 'Server start requested for each number' : 'auto-start is off');
  ms('ready', shown);
  if (process.env.DIGICN_OPEN_BROWSER === '1' && !panelNet.pipe) openBrowser(shown);
}

(async () => {
  const r = await netutil.listenWithFallback(server, { host: panelNet.requestedHost, port: panelNet.requestedPort, strict: panelNet.fromPlatform });
  if (!r.ok) {
    ms('listen.resolved', r.error, 'fail');
    syslog.add({ source: 'system', type: 'bind_failed', level: 'error', message: r.error, data: { attempts: r.attempts.slice(0, 30) } });
    console.error(`\n${r.error}\nChange "dashboard.host" / "dashboard.port" in config.json, or free the port.`);
    process.exit(1);
  }
  Object.assign(panelNet, { host: r.host, port: r.port, fellBack: r.fellBack, pipe: !!r.pipe });
  const why = r.attempts.filter((a) => !a.ok).slice(0, 4).map((a) => `${a.host}:${a.port} ${a.code}`).join(', ');
  ms('listen.resolved', r.fellBack ? `defined ${panelNet.requestedHost}:${panelNet.requestedPort} not usable (${why}) -> ${r.host}:${r.port}` : `${r.host}:${r.port}${panelNet.fromPlatform ? ' (from ' + hostPort.name + ')' : ''}`);
  if (r.fellBack) syslog.add({ source: 'system', type: 'port_changed', level: 'warn', message: `Dashboard could not use ${panelNet.requestedHost}:${panelNet.requestedPort} (${why}); listening on ${r.host}:${r.port} instead` });
  server.on('error', (err) => syslog.add({ source: 'exception', type: 'listener_error', level: 'error', message: 'Dashboard listener error: ' + err.message, loc: logger.errorLocation(err) }));
  ms('listening', panelNet.pipe ? 'named pipe ' + r.port : `${r.host}:${r.port}`);
  await onListening();
})().catch((e) => { // a bug while starting up: say so in the log, then stop (do not sit there half-started)
  syslog.add({ source: 'exception', type: 'startup_error', level: 'error', message: 'Startup failed: ' + e.message, loc: logger.errorLocation(e), data: { stack: String(e.stack || '').split('\n').slice(0, 10) } });
  console.error('Startup failed:', e);
  process.exit(1);
});

async function bye(code = 0) {
  if (closing) return;
  closing = true;
  console.log('\nShutting down...');
  try {
    for (const n of platform.all()) {
      await n.webhook.stop('dashboard');
      await n.manager.shutdown();
      n.chats.flush();
      n.contacts.flush();
    }
  } catch (e) { console.error('Shutdown problem: ' + e.message); }
  process.exit(typeof code === 'number' ? code : 0);
}
process.on('SIGINT', () => bye(0));
process.on('SIGTERM', () => bye(0));
