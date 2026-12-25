'use strict';
/**
 * activity.js - the App log (data/activity.jsonl): login, session, server, webhook and settings events.
 * Every entry is also copied to the System log. Kept for ACTIVITY_RETENTION_DAYS (default 30).
 */
const path = require('path');
const config = require('./config');
const sharedSyslog = require('./syslog');
const logger = require('./logger');
const { createLog, newId, daysAgoIso } = require('./jsonlog');

module.exports = function create(ctx) {
  const syslog = { add: (e) => sharedSyslog.add({ ...e, number: ctx.id, origin: 'app' }) }; // origin 'app' = shown in the App-log colour
  const log = createLog(path.join(ctx.dir, 'activity.jsonl'));

  const SESSION = new Set(['qr_required', 'login_success', 'session_restored', 'session_expired', 'session_lost', 'session_reset', 'session_event']);
  const SERVER = new Set(['session_files', 'session_not_saved', 'server_port_changed', 'process_start', 'process_stop', 'process_exit', 'process_crashed', 'auto_restart', 'panel_start']);
  const NO_MIRROR = new Set(['send', 'message_in']); // these get richer System log entries elsewhere

  function sourceOf(type) {
    if (SESSION.has(type)) return 'session';
    if (SERVER.has(type)) return 'server';
    if (type.startsWith('webhook')) return 'webhook';
    if (type === 'settings_changed') return 'settings';
    return 'system';
  }

  function add(type, message, extra = {}) {
    const loc = extra.loc || logger.callerLocation(); // who called activity.add (admin only: stripped from client responses)
    const entry = log.append({ id: newId(), ts: new Date().toISOString(), level: 'info', type, message, ...extra, ...(loc ? { loc } : {}) });
    if (!NO_MIRROR.has(type)) syslog.add({ source: sourceOf(type), type, level: entry.level, message, loc });
    return entry;
  }

  function list({ limit = 200, type } = {}) {
    return log.list({ limit, filter: type ? (e) => e.type === type : undefined });
  }
  function clear(by) {
    log.clear();
    add('log_cleared', 'App log cleared', { by });
  }
  function prune() { return log.prune(daysAgoIso(config.num('ACTIVITY_RETENTION_DAYS') || 30)); }

  return { file: path.join(ctx.dir, 'activity.jsonl'), add, list, clear, prune, onEntry: log.onEntry };
};
