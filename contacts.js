'use strict';
/** contacts.js - names and read markers for known chats (data/contacts.json). */
const fs = require('fs');
const path = require('path');

module.exports = function create(ctx) {
  const DIR = ctx.dir;
  const FILE = path.join(DIR, 'contacts.json');
  let map = {};
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (j && typeof j === 'object') map = j; } catch { /* first run */ }

  let timer = null;
  function save() {
    clearTimeout(timer);
    timer = setTimeout(flush, 200);
  }
  function flush() {
    clearTimeout(timer);
    fs.mkdirSync(DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
    fs.renameSync(tmp, FILE);
  }

  const get = (chatId) => map[chatId] || {};
  function setName(chatId, name) {
    const c = (map[chatId] = map[chatId] || {});
    const n = String(name || '').trim().slice(0, 60);
    if (n) c.name = n; else delete c.name;
    save();
  }
  /** WhatsApp profile name seen in an incoming message (does not override a name you set) */
  function setPushName(chatId, pushName) {
    if (!pushName) return;
    const c = (map[chatId] = map[chatId] || {});
    if (c.pushName !== pushName) { c.pushName = String(pushName).slice(0, 60); save(); }
  }
  function markRead(chatId, ts = new Date().toISOString()) {
    const c = (map[chatId] = map[chatId] || {});
    c.lastRead = ts;
    save();
  }

  return { get, setName, setPushName, markRead, flush };
};
