'use strict';
/** jsonlog.js - append-only JSON-lines log with size cap and time-based pruning. */
const fs = require('fs');
const path = require('path');

function createLog(file, { maxBytes = 15 * 1024 * 1024 } = {}) {
  const listeners = new Set();
  let writes = 0;

  function readAll() {
    try {
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
    } catch { return []; }
  }
  const writeAll = (arr) => fs.writeFileSync(file, arr.length ? arr.map((e) => JSON.stringify(e)).join('\n') + '\n' : '');

  function capSize() {
    try {
      if (fs.statSync(file).size <= maxBytes) return;
      const all = readAll();
      writeAll(all.slice(Math.floor(all.length * 0.4))); // drop the oldest 40%
    } catch { /* file not there yet */ }
  }

  function append(entry) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
    if (++writes % 50 === 0) capSize();
    for (const fn of listeners) { try { fn(entry); } catch { /* ignore listener errors */ } }
    return entry;
  }

  /** newest first */
  function list({ limit = 200, filter } = {}) {
    let all = readAll();
    if (filter) all = all.filter(filter);
    return all.slice(-Math.max(1, Math.min(limit, 5000))).reverse();
  }

  /** delete entries older than the ISO timestamp; returns how many were removed */
  function prune(cutoffIso) {
    const all = readAll();
    const keep = all.filter((e) => !e.ts || e.ts >= cutoffIso);
    if (keep.length !== all.length) { fs.mkdirSync(path.dirname(file), { recursive: true }); writeAll(keep); }
    return all.length - keep.length;
  }

  const count = () => readAll().length;
  const clear = () => { try { fs.rmSync(file, { force: true }); } catch { /* ignore */ } };
  const onEntry = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

  return { append, list, prune, count, clear, onEntry, file };
}

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const daysAgoIso = (days) => new Date(Date.now() - days * 86400000).toISOString();

module.exports = { createLog, newId, daysAgoIso };
