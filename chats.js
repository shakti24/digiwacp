'use strict';
const crypto = require('crypto');
/**
 * chats.js - conversation history (data/chats.json).
 *
 * One record per message:
 *   direction  'out' (we sent, via API or from the phone) | 'in' (received through the Webhook)
 *   ack        out: -1 failed | 0 pending | 1 sent | 2 delivered | 3 read | 4 played
 *   timeline   [{ts, kind:'api'|'webhook'|'system', text}]  what happened to this message, in order
 *   request / response / httpStatus / durationMs   raw API details (out, via API)
 */
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const config = require('./config');
const flags = require('./appconfig');

module.exports = function create(ctx) {
  const DIR = ctx.dir;
  const FILE = path.join(DIR, 'chats.json');
  const MAX = 5000;
  const ACK_LABEL = { '-1': 'failed', 0: 'pending', 1: 'sent', 2: 'delivered', 3: 'read', 4: 'played' };

  const bus = new EventEmitter(); // 'message' {record} | 'update' {record}
  let items = [];
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (Array.isArray(j)) items = j; } catch { /* first run */ }

  let timer = null;
  function save() { clearTimeout(timer); timer = setTimeout(flush, flags.RESOURCE_SAVER ? flags.SAVE_DEBOUNCE_MS : 150); } // fewer rewrites of the whole file when messages arrive in bursts
  function flush() {
    clearTimeout(timer);
    fs.mkdirSync(DIR, { recursive: true });
    if (items.length > MAX) items = items.slice(-MAX);
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(items));
    fs.renameSync(tmp, FILE);
  }

  // WhatsApp ids look like "true_9198..@c.us_3EB0ABC" - the last part is the unique bit
  const idKey = (id) => (typeof id === 'string' && id ? id.split('_').pop() : '');
  const find = (messageId) => { const k = idKey(messageId); return k ? items.find((m) => idKey(m.messageId) === k) : null; };
  const stamp = (ts) => ts || new Date().toISOString();

  const early = new Map(); // acks that arrive before we stored the message (idKey -> [{ack, ts}])
  function rememberEarly(k, ack, ts) {
    if (!early.has(k)) early.set(k, []);
    early.get(k).push({ ack, ts });
    setTimeout(() => early.delete(k), 120000).unref();
  }

  function setAck(rec, ack, ts, via) {
    const prev = rec.ack ?? 0;
    if (ack === -1) { rec.ack = -1; rec.deliveryFailed = true; }
    else if (ack > prev) rec.ack = ack;
    else return false;
    rec.timeline.push({ ts: stamp(ts), kind: 'webhook', text: `${via}: ${ACK_LABEL[ack] || 'ack ' + ack} (ack ${ack})` });
    return true;
  }

  /** a message we sent through the API; `result` comes from send.js */
  function addOutgoing(result) {
    const t0 = new Date(result.timestamp).getTime();
    const timeline = [];
    if (result.request) timeline.push({ ts: result.timestamp, kind: 'api', text: `Request sent to Server: POST ${result.request.url.replace(/^https?:\/\/[^/]+/, '')}` });
    const done = new Date(t0 + (result.durationMs || 0)).toISOString();
    if (result.ok) timeline.push({ ts: done, kind: 'api', text: `Server accepted the message (HTTP ${result.httpStatus}, ${result.durationMs} ms)` + (result.messageId ? ` · id ${idKey(result.messageId)}` : '') });
    else timeline.push({ ts: done, kind: 'api', text: `Failed${result.httpStatus ? ' (HTTP ' + result.httpStatus + ')' : ''}: ${result.error}` });

    // the Webhook's own fromMe echo (message.any) can race ahead of our API response and already be stored as
    // "sent from the phone" - if so, this is actually that same message: correct it instead of duplicating it
    const already = result.messageId && find(result.messageId);
    if (already && already.source === 'phone') {
      Object.assign(already, result, { direction: 'out', source: 'api', ack: result.ok ? Math.max(already.ack ?? 0, 1) : -1 });
      already.timeline.push(...timeline);
      const k2 = idKey(already.messageId);
      if (k2 && early.has(k2)) { for (const e of early.get(k2)) setAck(already, e.ack, e.ts, 'ack.changed'); early.delete(k2); }
      save();
      bus.emit('update', already);
      return already;
    }

    const rec = { ...result, direction: 'out', source: 'api', ack: result.ok ? 1 : -1, timeline };
    items.push(rec);

    const k = idKey(rec.messageId);
    if (k && early.has(k)) { for (const e of early.get(k)) setAck(rec, e.ack, e.ts, 'ack.changed'); early.delete(k); }
    save();
    bus.emit('message', rec);
    return rec;
  }

  /** a message received through the Webhook; null when it was already stored (retries, message.any + message.received) */
  function addIncoming(rec) {
    if (rec.messageId && find(rec.messageId)) return null;
    const stored = { ...rec, direction: 'in', timeline: [{ ts: stamp(rec.timestamp), kind: 'webhook', text: `${rec.viaEvent || 'message.received'}: message arrived` }] };
    items.push(stored);
    save();
    bus.emit('message', stored);
    return stored;
  }

  /** attach a downloaded picture to a stored message, or note why it could not be fetched (media = null) */
  function setMedia(id, media, note) {
    const rec = items.find((m) => m.id === id);
    if (!rec) return false;
    if (media) rec.media = media;
    rec.timeline.push({ ts: new Date().toISOString(), kind: 'api', text: note });
    save();
    bus.emit('update', rec);
    return true;
  }

  /** names of all picture files that messages still refer to */
  const mediaFiles = () => new Set(items.filter((m) => m.media && m.media.file).map((m) => m.media.file));

  /** look up one message by its own DigiCN id - used by the public API's GET /v1/media/<id> */
  const getById = (id) => items.find((m) => m.id === id) || null;

  /** a message sent from the phone itself (seen via message.any, not sent by this app) */
  function addPhoneOutgoing(rec) {
    if (rec.messageId && find(rec.messageId)) return null;
    const stored = { ...rec, direction: 'out', source: 'phone', ok: true, status: 'sent', ack: 1,
      timeline: [{ ts: stamp(rec.timestamp), kind: 'webhook', text: 'message.any: sent from the phone' }] };
    items.push(stored);
    save();
    bus.emit('message', stored);
    return stored;
  }

  /** delivery/read tick from the Webhook. returns true when a stored message was updated */
  function applyAck(messageId, ack, ts) {
    const rec = find(messageId);
    if (!rec) { const k = idKey(messageId); if (k) rememberEarly(k, ack, ts); return false; }
    if (setAck(rec, ack, ts, 'ack.changed')) { save(); bus.emit('update', rec); }
    return true;
  }

  /**
   * The other side deleted a message ("delete for everyone"). mode 'mark' keeps it and flags it (red alert in the page),
   * mode 'delete' removes it from the chat. Chosen in appconfig.js (DELETED_MESSAGE_MODE). Returns true when we had it.
   */
  function markDeleted(messageId, mode, ts) {
    const rec = find(messageId);
    if (!rec) return false;
    if (mode === 'mark') {
      if (rec.deleted) return true;
      rec.deleted = true;
      rec.deletedAt = stamp(ts);
      rec.timeline.push({ ts: rec.deletedAt, kind: 'webhook', text: 'message.deleted: the message was deleted on WhatsApp' });
      save();
      bus.emit('revoked', { chatId: rec.chatId, id: rec.id });
    } else {
      items = items.filter((m) => m !== rec);
      flush();
      bus.emit('revoked', { chatId: rec.chatId, id: null });
    }
    return true;
  }

  const list = () => items;
  const forChat = (chatId, limit = 400) => items.filter((m) => m.chatId === chatId).slice(-limit);
  function clear() { items = []; flush(); }

  /** remove every message of ONE chat (the contact name stays). Returns how many were removed. */
  function clearChat(chatId) {
    const before = items.length;
    items = items.filter((m) => m.chatId !== chatId);
    if (items.length !== before) { flush(); bus.emit('cleared', { chatId }); }
    return before - items.length;
  }

  /** Merge messages from a downloaded chat log. Messages we already have (same id / WhatsApp message id) are skipped. */
  function importMessages(chatId, msgs) {
    let added = 0, skipped = 0;
    const merging = items.some((m) => m.chatId === chatId); // empty chat: keep the file's order exactly
    for (const raw of msgs) {
      if (!raw || typeof raw !== 'object' || (raw.direction !== 'in' && raw.direction !== 'out')) { skipped++; continue; }
      const ts = new Date(raw.timestamp);
      if (Number.isNaN(ts.getTime())) { skipped++; continue; }
      const dup = items.some((m) => (raw.id && m.id === raw.id) || (raw.messageId && idKey(m.messageId) === idKey(raw.messageId)));
      if (dup) { skipped++; continue; }
      const str = (v, n) => (v === undefined || v === null ? undefined : String(v).slice(0, n));
      const rec = {
        id: str(raw.id, 40) || crypto.randomUUID(), chatId, direction: raw.direction, timestamp: ts.toISOString(),
        message: str(raw.message, 20000) || '', type: str(raw.type, 20) || 'chat', messageId: str(raw.messageId, 120) || null,
        ok: raw.ok !== false, status: str(raw.status, 20) || (raw.direction === 'in' ? 'received' : 'sent'),
        ack: Number.isFinite(Number(raw.ack)) ? Number(raw.ack) : (raw.direction === 'out' ? 1 : undefined),
        source: str(raw.source, 20), sender: str(raw.sender, 80), error: str(raw.error, 300),
        timeline: Array.isArray(raw.timeline) ? raw.timeline.slice(0, 40).map((t) => ({ ts: str(t && t.ts, 40) || '', kind: str(t && t.kind, 10) || 'system', text: str(t && t.text, 300) || '' })) : [],
        imported: true,
      };
      rec.timeline.push({ ts: new Date().toISOString(), kind: 'system', text: 'Loaded from a chat log file' });
      items.push(rec); added++;
    }
    if (added) { if (merging) items.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0)); flush(); bus.emit('imported', { chatId }); }
    return { added, skipped };
  }

  /** drop messages older than CHAT_HISTORY_DAYS (0 = keep) */
  function prune() {
    const days = config.num('CHAT_HISTORY_DAYS');
    if (!days) return 0;
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    const before = items.length;
    items = items.filter((m) => !m.timestamp || m.timestamp >= cutoff);
    if (items.length !== before) save();
    return before - items.length;
  }

  return { bus, ACK_LABEL, addOutgoing, addIncoming, addPhoneOutgoing, applyAck, markDeleted, setMedia, mediaFiles, getById, list, forChat, clear, clearChat, importMessages, prune, flush };
};