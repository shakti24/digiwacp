'use strict';
/**
 * webhook.js - DigiCN WACP Webhook: receives events from the Server (OpenWA integration-webhook plugin).
 *
 * Follows the receiver practices from the OpenWA docs:
 *   - checks X-Webhook-Secret (timing-safe) BEFORE reading the body        -> 401
 *   - body limit 2 MB                                                       -> 413
 *   - malformed JSON / not an OpenWA envelope                               -> 400
 *   - stores the event BEFORE answering, then answers 204
 *   - ignores duplicates (retries): Idempotency-Key header, or sessionId:event:messageId
 *
 * Events handled:
 *   message.received  -> incoming chat message          message.any   -> also messages sent from the phone
 *   ack.changed       -> delivery / read ticks          session.*     -> App log
 * Every event is also written to the System log. Runs inside the Dashboard, or alone: node webhook.js
 */
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const EventEmitter = require('events');

const config = require('./config');
const flags = require('./appconfig');
const { createLog, newId, daysAgoIso } = require('./jsonlog');
const sharedSyslog = require('./syslog');
const logger = require('./logger');
const netutil = require('./netutil');

config.load();

module.exports = function create(ctx) {
  const { activity, chats, contacts, media } = ctx;
  const sender = ctx.sender;
  const syslog = { add: (e) => sharedSyslog.add({ ...e, number: ctx.id }) };

  const PATH = '/webhook';
  const MAX_BODY = 2 * 1024 * 1024;
  const events = createLog(path.join(ctx.dir, 'webhook-events.jsonl'));
  const bus = new EventEmitter();

  const counters = { received: 0, rejected: 0, duplicates: 0, errors: 0 };
  let server = null;
  let startedAt = null;
  let lastEventAt = null;
  let lastError = null;
  let lastRejectLog = 0;
  const seen = new Set();

  const remember = (key) => { seen.add(key); if (seen.size > 4000) seen.delete(seen.values().next().value); };
  for (const e of events.list({ limit: 1500 })) if (e.key) seen.add(e.key);

  // ----------------------------------------------------------------- helpers ----
  function secretOk(supplied) {
    const expected = ctx.secret;
    if (!expected || config.isPlaceholder(expected)) return false;
    const a = crypto.createHash('sha256').update(String(supplied || '')).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    return crypto.timingSafeEqual(a, b);
  }

  function trim(v, depth = 0) {
    if (typeof v === 'string') return v.length > 1500 ? v.slice(0, 1500) + `… [${v.length - 1500} more characters]` : v;
    if (depth > 8 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.slice(0, 50).map((x) => trim(x, depth + 1));
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = trim(x, depth + 1);
    return out;
  }

  const toIso = (sec) => {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return new Date().toISOString();
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  };
  const idOf = (v) => (typeof v === 'string' ? v : v && typeof v === 'object' ? v._serialized || (typeof v.id === 'string' ? v.id : null) : null);
  const shortId = (id) => (typeof id === 'string' ? id.split('_').pop() : '');
  const ackParts = (p) => {
    const a = p && p.ack;
    if (a && typeof a === 'object') return { id: idOf(a.id), ack: Number(a.ack) };
    return { id: idOf(p && p.id), ack: Number(a) };
  };

  // Newer WhatsApp sends "<digits>@lid" in message.from, which is NOT the phone number. The real number is in
  // sender.id / contact.id as "<digits>@c.us". Use that when available so one person = one chat.
  const isCus = (v) => typeof v === 'string' && v.endsWith('@c.us');
  function phoneChatId(m, fallback) {
    try { return phoneChatIdRaw(m, fallback); } catch { return fallback; }
  }
  function phoneChatIdRaw(m, fallback) {
    if (m.fromMe) {                                       // sender is ourselves: use the chat/contact side instead
      const c = [idOf(m.chat && m.chat.contact && m.chat.contact.id), idOf(m.chat && m.chat.id), idOf(m.contact && m.contact.id)].find(isCus);
      return isCus(fallback) ? fallback : c || fallback;
    }
    const sid = idOf(m.sender && m.sender.id);
    const cids = [m.contact, m.sender && m.sender.contact, m.chat && m.chat.contact].map((c) => idOf(c && c.id)).filter(isCus);
    if (isCus(sid) && cids.includes(sid)) return sid;     // both agree: most reliable
    if (isCus(sid)) return sid;
    if (cids.length) return cids[0];
    const cid = idOf(m.chat && m.chat.id);
    if (isCus(cid)) return cid;
    return fallback;
  }

  function summarize(event, payload) {
    try { return summarizeRaw(event, payload); } catch { return ''; }
  }
  function summarizeRaw(event, payload) {
    const p = payload || {};
    const m = p.message;
    if (event.startsWith('message') && m) {
      const who = m.fromMe ? `to ${phoneChatId(m, m.to || m.chatId) || '?'}` : phoneChatId(m, m.from || m.chatId) || 'unknown';
      // for pictures/files `body` is not text (a base64 preview, or empty): the user's words are in `caption`
      const isMedia = !!m.type && m.type !== 'chat';
      const text = isMedia ? String(m.caption || '') : String(m.body || '');
      return `${who}: ${String(text || (isMedia ? `[${m.type}]` : '')).slice(0, 120)}`;
    }
    if (event === 'ack.changed') {
      const { id, ack } = ackParts(p);
      return `Message ${shortId(id) || '?'} → ${chats.ACK_LABEL[ack] || 'ack ' + ack}`;
    }
    if (event === 'session.logout') return 'Session logged out' + (p.details && p.details.reason ? ` (${p.details.reason})` : '');
    if (event === 'session.state.changed' && p.details) return `State: ${p.details.prev ?? '?'} → ${p.details.next ?? '?'}`;
    return '';
  }

  function dedupeKey(req, body) {
    const idem = req.headers['idempotency-key'];
    if (idem) return 'idem:' + String(idem).slice(0, 200);
    const p = body.payload || {};
    let mid = p.message ? idOf(p.message.id) : null;
    if (!mid && body.event === 'ack.changed') { const a = ackParts(p); mid = a.id ? `${a.id}#${a.ack}` : null; }
    return mid ? `${body.sessionId || ''}:${body.event}:${mid}` : null;
  }

  // ------------------------------------------------------------------ pictures ----
  // The webhook only carries picture metadata. We ask the Server to decrypt it right away (links expire), one at a time.
  let mediaQueue = Promise.resolve();
  function fetchPicture(stored, m) {
    mediaQueue = mediaQueue.then(async () => {
      const r = await sender.decryptMedia(m);
      syslog.add({ source: 'api', type: 'media.decrypt', level: r.ok ? 'info' : 'warn', chatId: stored.chatId,
        message: r.ok ? `Picture fetched from the Server (HTTP ${r.httpStatus}, ${r.durationMs} ms)` : `Could not fetch the picture [${r.errorCode || 'ERROR'}]: ${r.error}`,
        data: config.bool('LOG_API_BODIES') ? { request: r.request, httpStatus: r.httpStatus, response: r.response } : undefined });
      let saved = r.ok ? media.saveDataUrl(r.dataUrl) : null;
      if (saved && !saved.ok) { chats.setMedia(stored.id, null, `Picture rejected: ${saved.error}`); return; }
      if (saved) return void chats.setMedia(stored.id, { file: saved.file, mime: saved.mime, size: saved.size }, `Picture downloaded from the Server (${Math.round(saved.size / 1024)} KB)`);
      const thumb = media.thumbFromBody(m.body);               // fall back to the small preview WhatsApp sent along
      const t = thumb && media.saveBuffer(thumb);
      if (t && t.ok) chats.setMedia(stored.id, { file: t.file, mime: t.mime, size: t.size, preview: true }, `Full picture not available (${r.error}); showing the small preview`);
      else chats.setMedia(stored.id, null, `Picture could not be fetched: ${r.error}`);
    }).catch(() => {});
  }

  // ------------------------------------------------------------ side effects ----
  /** A message was deleted on WhatsApp. The payload shape differs between versions, so every likely id field is tried. */
  function handleDeleted(p, record) {
    const m = (p && p.message) || {};
    const cands = [idOf(m.id), idOf(m.protocolMessageKey), idOf(m.revokedMessageId), idOf(p.id), idOf(p.messageId), idOf(p.key)]
      .concat(Array.isArray(p.messageIds) ? p.messageIds.map(idOf) : [], Array.isArray(p.ids) ? p.ids.map(idOf) : []).filter(Boolean);
    const mode = flags.DELETED_MESSAGE_MODE === 'mark' ? 'mark' : 'delete';
    let hit = false;
    for (const id of cands) { if (chats.markDeleted(id, mode, record.ts)) { hit = true; break; } }
    if (hit) {
      if (mode === 'delete') ctx.media.prune(chats.mediaFiles());
      activity.add('message_deleted', mode === 'mark' ? 'A message was deleted on WhatsApp - marked as deleted' : 'A message was deleted on WhatsApp - removed from the chat', { level: 'warn' });
    }
    return hit;
  }

  function handleEvent(body, record) {
    const { event } = body;
    const p = body.payload || {};

    if (event === 'message.received' || event === 'message.any') {
      const m = p.message;
      if (!m) return;
      if (m.type === 'revoked' || m.subtype === 'revoked' || m.type === 'protocol' && m.subtype === 'revoke') { record.matched = handleDeleted(p, record); return; } // some versions report a delete as a special message
      const mid = idOf(m.id);
      // for pictures/files `body` is not text (a base64 preview, or empty): the user's words are in `caption`
      const isMedia = !!m.type && m.type !== 'chat';
      const text = isMedia ? String(m.caption || '') : String(m.body || '');
      const base = { id: newId(), ok: true, timestamp: toIso(m.timestamp), message: text, type: m.type || 'chat',
        isGroup: !!(m.isGroupMsg || String(m.from).endsWith('@g.us') || String(m.to).endsWith('@g.us')), messageId: mid, eventId: record.id, viaEvent: event };

      if (m.fromMe) {                       // sent from the phone (only visible with message.any)
        const chatId = base.isGroup ? (m.to || m.chatId) : phoneChatId(m, m.to || m.chatId);
        if (event === 'message.any' && chatId) chats.addPhoneOutgoing({ ...base, status: 'sent', chatId });
        return;
      }
      if (!m.from) return;
      const from = base.isGroup ? m.from : phoneChatId(m, m.from);   // group chats keep the @g.us id
      const sender = (m.sender && (m.sender.pushname || m.sender.name)) || m.notifyName || null;
      if (sender) contacts.setPushName(from, sender);
      const stored = chats.addIncoming({ ...base, status: 'received', chatId: from, sender });
      if (stored) {
        activity.add('message_in', `Message received from ${from}`);
        if (m.type === 'image') fetchPicture(stored, m);
      }
    } else if (event === 'ack.changed') {
      const { id, ack } = ackParts(p);
      if (id && Number.isFinite(ack)) record.matched = chats.applyAck(id, ack, record.ts);
    } else if (event === 'message.deleted') {
      record.matched = handleDeleted(p, record);
    } else if (event === 'session.logout') {
      activity.add('session_event', 'Server reported: ' + summarize(event, p), { level: 'warn' });
    } else if (event === 'session.state.changed') {
      activity.add('session_event', 'Server reported: ' + summarize(event, p));
    }
  }

  // ------------------------------------------------------------------ server ----
  function reject(res, code, text) {
    counters.rejected++;
    res.writeHead(code, { 'Content-Type': 'text/plain' });
    res.end(text);
    bus.emit('status', status());
    if (Date.now() - lastRejectLog > 5000) {
      lastRejectLog = Date.now();
      const why = code === 401 ? 'wrong or missing secret (restart the Server if you just changed it)' : code === 413 ? 'payload too large' : 'invalid body';
      syslog.add({ source: 'webhook', type: 'rejected', level: 'warn', message: `Webhook call rejected (HTTP ${code}): ${why}` });
    }
  }

  function onRequest(req, res) {
    if (req.method !== 'POST' || req.url.split('?')[0] !== PATH) { res.writeHead(404); return res.end(); }
    if (!secretOk(req.headers['x-webhook-secret'])) { req.resume(); return reject(res, 401, 'Unauthorized'); }

    let size = 0;
    const parts = [];
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY) { aborted = true; reject(res, 413, 'Payload too large'); req.destroy(); return; }
      parts.push(c);
    });
    req.on('error', () => { aborted = true; });
    req.on('end', () => {
      if (aborted) return;
      let body;
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return reject(res, 400, 'Invalid JSON'); }
      if (!body || typeof body !== 'object' || typeof body.event !== 'string' || !body.event) return reject(res, 400, 'Not an OpenWA event');

      const key = dedupeKey(req, body);
      if (key && seen.has(key)) {
        counters.duplicates++;
        res.writeHead(204); res.end();
        return bus.emit('status', status());
      }

      // the Webhook page shows this payload verbatim, so never let a picture's base64 body land in it -
      // redact first (picture data -> "<N characters, picture data>"), the same way the System log already does
      const safePayload = media.redact(trim(body.payload));
      const record = {
        id: newId(), ts: new Date().toISOString(), event: body.event, sessionId: body.sessionId || null,
        summary: summarize(body.event, body.payload), key, test: req.headers['x-digicn-test'] === '1', payload: safePayload,
      };
      try {
        events.append(record);
        if (key) remember(key);
        counters.received++;
        lastEventAt = record.ts;
        handleEvent(body, record);
        const sysMsg = `${body.event}${record.summary ? ' · ' + record.summary : ''}${record.matched === false ? ' (no matching message in the chat history)' : ''}`;
        syslog.add({ source: 'webhook', type: body.event, level: 'info', message: sysMsg, data: safePayload });
      } catch (err) {
        counters.errors++;
        lastError = err.message;
        syslog.add({ source: 'webhook', type: 'handler_error', level: 'error', message: `Could not store ${body.event} event: ${err.message}`, loc: logger.errorLocation(err), data: { stack: String(err.stack || '').split('\n').slice(0, 8) } });
        res.writeHead(500); res.end('Could not store event');
        return bus.emit('status', status());
      }
      res.writeHead(204); res.end();
      bus.emit('event', record);
      bus.emit('status', status());
    });
  }

  function status() {
    const h = ctx.net.webhook ? ctx.net.webhook.host : config.get('WEBHOOK_HOST'); // what we really bound to (see start())
    const p = ctx.webhookPort;
    const evs = config.get('WEBHOOK_EVENTS');
    return {
      enabled: config.bool('WEBHOOK_ENABLED'),
      running: !!server,
      host: h,
      port: p,
      definedPort: ctx.configuredWebhookPort,
      portChanged: !!ctx.net.webhook && ctx.net.webhook.port !== ctx.configuredWebhookPort,
      listenUrl: `http://${netutil.displayHost(h)}:${p}${PATH}`,
      targetUrl: ctx.webhookTargetUrl(),
      secretSet: !config.isPlaceholder(ctx.secret) && ctx.secret.length >= 8,
      events: evs,
      ticksEnabled: /(^|[\s,])(all|ack\.changed|\*)([\s,]|$)/i.test(evs),
      startedAt, lastEventAt, lastError,
      counters: { ...counters },
    };
  }

  async function start(by = 'system') {
    if (server) return { ok: false, error: 'Webhook is already running.' };
    if (!config.bool('WEBHOOK_ENABLED')) { lastError = null; bus.emit('status', status()); return { ok: false, error: 'Webhook is turned off in Settings.' }; }
    if (!(!config.isPlaceholder(ctx.secret) && ctx.secret.length >= 8)) { lastError = 'Webhook secret is not set (Settings → Webhook).'; bus.emit('status', status()); return { ok: false, error: lastError }; }

    const srv = http.createServer(onRequest);
    srv.requestTimeout = 30000;
    const before = ctx.webhookTargetUrl();
    // defined address + port first; if the machine refuses them (busy, reserved, no 0.0.0.0) the next workable ones are used
    const r = await netutil.listenWithFallback(srv, { host: config.get('WEBHOOK_HOST'), port: ctx.configuredWebhookPort });
    if (!r.ok) {
      lastError = r.error + ' Change the Webhook port in Settings.';
      activity.add('webhook_error', `Webhook could not start: ${lastError}`, { level: 'error' });
      syslog.add({ source: 'webhook', type: 'bind_failed', level: 'error', message: lastError, data: { attempts: r.attempts.slice(0, 30) } });
      bus.emit('status', status());
      return { ok: false, error: lastError };
    }
    ctx.net.webhook = { host: r.host, port: r.port };
    server = srv;
    startedAt = new Date().toISOString();
    lastError = null;
    srv.on('error', (err) => {
      lastError = err.message;
      syslog.add({ source: 'webhook', type: 'listener_error', level: 'error', message: 'Webhook listener error: ' + err.message, loc: logger.errorLocation(err) });
      bus.emit('status', status());
    });
    const s = status();
    if (r.fellBack) activity.add('webhook_port_changed', `Webhook uses ${r.host}:${r.port} instead of the defined ${config.get('WEBHOOK_HOST')}:${ctx.configuredWebhookPort}`, { by, level: 'warn' });
    activity.add('webhook_start', `Webhook listening on ${s.listenUrl}`, { by, level: 'success' });
    if (before !== ctx.webhookTargetUrl() && ctx.manager && ctx.manager.snapshot().managed) {
      activity.add('webhook_port_changed', 'The Webhook address changed while the Server is running: restart the Server so it sends events to the new address.', { by, level: 'warn' });
    }
    bus.emit('status', status());
    return { ok: true };
  }

  function stop(by = 'system') {
    return new Promise((resolve) => {
      if (!server) return resolve({ ok: true });
      const srv = server;
      server = null;
      startedAt = null;
      ctx.net.webhook = null; // the next start looks for the defined port again
      srv.close(() => resolve({ ok: true }));
      if (srv.closeAllConnections) srv.closeAllConnections();
      activity.add('webhook_stop', 'Webhook stopped', { by });
      bus.emit('status', status());
    });
  }

  async function restart(by = 'system') { await stop(by); return start(by); }

  /** Sends a harmless test event to our own receiver (proves port, secret and storage work). */
  async function selfTest() {
    const s = status();
    if (!s.running) return { ok: false, error: 'Webhook is not running.' };
    const h = netutil.connectHost(s.host);
    try {
      const res = await fetch(`http://${h}:${s.port}${PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': ctx.secret, 'X-DigiCN-Test': '1', 'Idempotency-Key': 'test-' + newId() },
        body: JSON.stringify({ webhookId: 'test', sessionId: ctx.sessionId, event: 'test.ping', payload: { note: 'Test event from the DigiCN WACP Dashboard' }, timestamp: Date.now() }),
        signal: AbortSignal.timeout(5000),
      });
      return res.status === 204 ? { ok: true } : { ok: false, error: `Receiver answered HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, error: 'Could not reach the receiver: ' + e.message };
    }
  }

  const listEvents = ({ limit = 100, event } = {}) => events.list({ limit, filter: event ? (e) => e.event === event : undefined });
  const clearEvents = () => { events.clear(); seen.clear(); };
  const prune = () => events.prune(daysAgoIso(config.num('LOG_RETENTION_DAYS') || 7));

  return { bus, start, stop, restart, status, selfTest, listEvents, clearEvents, prune, eventsFile: events.file };
};
