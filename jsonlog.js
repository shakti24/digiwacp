'use strict';
/**
 * jsonlog.js - append-only JSON-lines log with size cap and time-based pruning.
 *
 * Light on the machine (appconfig.js RESOURCE_SAVER):
 *  - the newest entries are kept in memory, so listing never re-reads and re-parses the whole file;
 *  - writes are batched (one append every LOG_FLUSH_MS instead of one per entry); errors are written at once;
 *  - pending lines are flushed on exit, so a normal shutdown loses nothing.
 */
const fs = require('fs');
const path = require('path');
const flags = require('./appconfig');

const all = new Set(); // every log, so one exit hook can flush them all
let exitHooked = false;
function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', () => { for (const l of all) { try { l.flush(); } catch { /* ignore */ } } });
}

function createLog(file, { maxBytes = 15 * 1024 * 1024 } = {}) {
  const listeners = new Set();
  let writes = 0;
  let pending = [];
  let timer = null;
  let cache = null;        // newest entries, oldest first (null = not loaded yet)
  let cacheComplete = false; // true when `cache` holds the whole file
  const CACHE_MAX = Math.max(100, flags.LOG_CACHE_ENTRIES);

  function readAll() {
    try {
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
    } catch { return []; }
  }
  const writeAll = (arr) => fs.writeFileSync(file, arr.length ? arr.map((e) => JSON.stringify(e)).join('\n') + '\n' : '');

  function loadCache() {
    if (cache) return;
    const everything = readAll(); // once per process
    cacheComplete = everything.length <= CACHE_MAX;
    cache = cacheComplete ? everything : everything.slice(-CACHE_MAX);
  }
  function resetCache() { cache = null; cacheComplete = false; }

  function flush() {
    clearTimeout(timer); timer = null;
    if (!pending.length) return;
    const text = pending.join('');
    pending = [];
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, text); } catch (e) { console.error('Log write failed (' + path.basename(file) + '): ' + e.message); }
    if (++writes % 20 === 0) capSize();
  }

  function capSize() {
    try {
      if (fs.statSync(file).size <= maxBytes) return;
      const everything = readAll();
      writeAll(everything.slice(Math.floor(everything.length * 0.4))); // drop the oldest 40%
      resetCache();
    } catch { /* file not there yet */ }
  }

  function append(entry) {
    pending.push(JSON.stringify(entry) + '\n');
    if (cache) {
      cache.push(entry);
      if (cache.length > CACHE_MAX) { cache.shift(); cacheComplete = false; }
    }
    if (!flags.RESOURCE_SAVER || entry.level === 'error' || pending.length >= 200) flush();
    else if (!timer) { timer = setTimeout(flush, flags.LOG_FLUSH_MS); if (timer.unref) timer.unref(); }
    for (const fn of listeners) { try { fn(entry); } catch { /* ignore listener errors */ } }
    return entry;
  }

  /** newest first */
  function list({ limit = 200, filter } = {}) {
    const max = Math.max(1, Math.min(limit, 5000));
    loadCache();
    const out = [];
    for (let i = cache.length - 1; i >= 0 && out.length < max; i--) if (!filter || filter(cache[i])) out.push(cache[i]);
    if (out.length >= max || cacheComplete) return out;
    // the cache does not reach back far enough for this filter/limit: fall back to the whole file
    flush();
    let everything = readAll();
    if (filter) everything = everything.filter(filter);
    return everything.slice(-max).reverse();
  }

  /** delete entries older than the ISO timestamp; returns how many were removed */
  function prune(cutoffIso) {
    flush();
    // cheap exit: the oldest entry we know of is still recent enough, and the whole file is in memory
    loadCache();
    if (cacheComplete && (!cache.length || !cache[0].ts || cache[0].ts >= cutoffIso)) return 0;
    const everything = readAll();
    const keep = everything.filter((e) => !e.ts || e.ts >= cutoffIso);
    if (keep.length !== everything.length) { fs.mkdirSync(path.dirname(file), { recursive: true }); writeAll(keep); resetCache(); }
    return everything.length - keep.length;
  }

  const count = () => { flush(); return readAll().length; };
  const clear = () => { pending = []; clearTimeout(timer); timer = null; resetCache(); try { fs.rmSync(file, { force: true }); } catch { /* ignore */ } };
  const onEntry = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

  const api = { append, list, prune, count, clear, onEntry, flush, file };
  all.add(api);
  hookExit();
  return api;
}

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const daysAgoIso = (days) => new Date(Date.now() - days * 86400000).toISOString();

/** write every pending log line now (used before a deliberate exit) */
const flushAll = () => { for (const l of all) { try { l.flush(); } catch { /* ignore */ } } };

module.exports = { createLog, newId, daysAgoIso, flushAll };
