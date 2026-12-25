'use strict';
/**
 * syslog.js - the System log (data/system-log.jsonl).
 * Records every API call to the Server, every webhook event, session/server events, settings changes,
 * milestones and errors. Kept for LOG_RETENTION_DAYS (default 7); older records are deleted automatically.
 *
 * entry: { id, ts, source, origin, type, level, message, loc?, chatId?, number?, data? }
 *   source: api | webhook | session | server | settings | system | milestone | exception
 *   origin: 'sys' (written directly) | 'app' (mirrored from the App log) | 'milestone'  -> colour in the admin pages
 *   loc:    "file.js:line" of the code that wrote the entry (admin only, appconfig.js LOG_CALLER_LOCATION)
 */
const path = require('path');
const config = require('./config');
const logger = require('./logger');
const { createLog, newId, daysAgoIso } = require('./jsonlog');

const log = createLog(path.join(__dirname, 'data', 'system-log.jsonl'));

/** shrink big values (e.g. base64 media) before they are stored */
function trim(v, depth = 0) {
  if (typeof v === 'string') return v.length > 600 ? v.slice(0, 600) + `… [${v.length - 600} more characters]` : v;
  if (depth > 6 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.slice(0, 30).map((x) => trim(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = trim(x, depth + 1);
  return out;
}

function add({ source = 'system', origin = 'sys', type, level = 'info', message, chatId, data, ts, number, loc }) {
  const entry = { id: newId(), ts: ts || new Date().toISOString(), source, origin, type, level, message };
  const where = loc || logger.callerLocation();
  if (where) entry.loc = where;
  if (number) entry.number = number;
  if (chatId) entry.chatId = chatId;
  if (data !== undefined) entry.data = trim(data);
  return log.append(entry);
}

// milestones are stored here too (one timeline, one retention rule)
logger.setSink((e) => add(e));

/** `includeHidden`: milestones are left out unless asked for (source = 'milestone'), so the normal list stays readable */
function list({ limit = 300, source, level, q, number } = {}) {
  const needle = q ? String(q).toLowerCase() : '';
  return log.list({
    limit,
    filter: (e) =>
      (source ? e.source === source : e.source !== 'milestone') && (!number || e.number === number) && (!level || e.level === level) &&
      (!needle || (e.message || '').toLowerCase().includes(needle) || (e.type || '').toLowerCase().includes(needle) || (e.chatId || '').includes(needle) || (e.loc || '').toLowerCase().includes(needle)),
  });
}

function prune() {
  const days = config.num('LOG_RETENTION_DAYS') || 7;
  return log.prune(daysAgoIso(days));
}

/** kept for compatibility: pruning is now driven by app.js's single hourly timer */
function start() { try { prune(); } catch { /* keep going */ } }

const clear = () => log.clear();

module.exports = { file: log.file, add, list, prune, start, clear, count: log.count, onEntry: log.onEntry, trim, flush: log.flush };
