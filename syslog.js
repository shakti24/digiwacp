'use strict';
/**
 * syslog.js - the System log (data/system-log.jsonl).
 * Records every API call to the Server, every webhook event, session/server events and settings changes.
 * Kept for LOG_RETENTION_DAYS (default 7); older records are deleted automatically.
 *
 * entry: { id, ts, source, type, level, message, chatId?, data? }
 * source: api | webhook | session | server | settings | system
 */
const path = require('path');
const config = require('./config');
const { createLog, newId, daysAgoIso } = require('./jsonlog');

const log = createLog(path.join(__dirname, 'data', 'system-log.jsonl'));
let timer = null;

/** shrink big values (e.g. base64 media) before they are stored */
function trim(v, depth = 0) {
  if (typeof v === 'string') return v.length > 600 ? v.slice(0, 600) + `… [${v.length - 600} more characters]` : v;
  if (depth > 6 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.slice(0, 30).map((x) => trim(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = trim(x, depth + 1);
  return out;
}

function add({ source = 'system', type, level = 'info', message, chatId, data, ts, number }) {
  const entry = { id: newId(), ts: ts || new Date().toISOString(), source, type, level, message };
  if (number) entry.number = number;
  if (chatId) entry.chatId = chatId;
  if (data !== undefined) entry.data = trim(data);
  return log.append(entry);
}

function list({ limit = 300, source, level, q, number } = {}) {
  const needle = q ? String(q).toLowerCase() : '';
  return log.list({
    limit,
    filter: (e) =>
      (!source || e.source === source) && (!number || e.number === number) && (!level || e.level === level) &&
      (!needle || (e.message || '').toLowerCase().includes(needle) || (e.type || '').toLowerCase().includes(needle) || (e.chatId || '').includes(needle)),
  });
}

function prune() {
  const days = config.num('LOG_RETENTION_DAYS') || 7;
  return log.prune(daysAgoIso(days));
}

/** prune now and then every hour */
function start() {
  try { prune(); } catch { /* keep going */ }
  clearInterval(timer);
  timer = setInterval(() => { try { prune(); } catch { /* keep going */ } }, 3600 * 1000);
  timer.unref();
}

const clear = () => log.clear();

module.exports = { add, list, prune, start, clear, count: log.count, onEntry: log.onEntry, trim };
