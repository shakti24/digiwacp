'use strict';
/**
 * platform.js - the list of businesses and the WhatsApp numbers each one owns (data/platform.json),
 * plus the live bundle (number.js) of every number.
 *
 * First start after an upgrade: the single number of v1.x becomes number "main" of business "default" and its
 * files move from data/ into data/sessions/main/. Nothing is deleted.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const flags = require('./appconfig');
const phone = require('./phone');
const logger = require('./logger');
const { build, SESSIONS } = require('./number');

const DATA = path.join(__dirname, 'data');
const FILE = path.join(DATA, 'platform.json');
const MOVE = ['chats.json', 'contacts.json', 'activity.jsonl', 'webhook-events.jsonl', 'media'];
const ID_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;

let db = null;
const live = new Map();
const keyIndex = new Map(); // sha256(raw key) -> { numberId, keyId }

function reindexKeys() {
  keyIndex.clear();
  for (const rec of db.numbers) for (const k of rec.apiKeys || []) keyIndex.set(k.hash, { numberId: rec.id, keyId: k.id });
}
const hashKey = (raw) => crypto.createHash('sha256').update(String(raw)).digest('hex');

function save() {
  fs.mkdirSync(DATA, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, FILE);
}

/** several quick changes (e.g. a key's "last used" stamp on every API call) become one disk write a few seconds later */
let saveTimer = null;
function saveSoon(ms = 5000) {
  if (!flags.RESOURCE_SAVER) return save();
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; try { save(); } catch (e) { console.error('Could not save data/platform.json: ' + e.message); } }, ms);
  if (saveTimer.unref) saveTimer.unref();
}
process.on('exit', () => { if (saveTimer) { try { save(); } catch { /* ignore */ } } });

function migrate() {
  const dest = path.join(SESSIONS, 'main');
  fs.mkdirSync(dest, { recursive: true });
  const moved = [];
  for (const f of MOVE) {
    const from = path.join(DATA, f), to = path.join(dest, f);
    if (fs.existsSync(from) && !fs.existsSync(to)) { fs.renameSync(from, to); moved.push(f); }
  }
  return moved;
}

function load() {
  logger.milestone('platform', 'load.begin', 'reading data/platform.json');
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (j && Array.isArray(j.numbers)) db = j; } catch { /* first run */ }
  let moved = [];
  if (!db) {
    db = { version: 1, businesses: [{ id: 'default', name: 'Default business' }], numbers: [{ id: 'main', businessId: 'default', label: 'Main number' }] };
    save();
  }
  logger.milestone('platform', 'db.ready', `${db.numbers.length} number(s), ${db.businesses.length} business(es)`);
  for (const rec of db.numbers) { if (!rec.apiKeys) rec.apiKeys = []; if (!rec.outbound) rec.outbound = []; if (rec.licenseKey === undefined) rec.licenseKey = ''; if (rec.clientAccess === undefined) rec.clientAccess = null; }
  moved = migrate();
  logger.milestone('platform', 'migrate.done', moved.length ? 'moved ' + moved.join(', ') : 'nothing to move');
  for (const rec of db.numbers) if (!live.has(rec.id)) live.set(rec.id, build(rec));
  reindexKeys();
  logger.milestone('platform', 'numbers.built', `${live.size} number(s) running as bundles`);
  logger.milestone('platform', 'keys.indexed', `${keyIndex.size} API key(s)`);
  return { moved };
}

const get = (id) => live.get(id || 'main') || null;
const all = () => db.numbers.map((r) => live.get(r.id)).filter(Boolean);
const describe = (n) => { const d = n.dedicatedNumber(); return { id: n.id, label: n.label, businessId: n.businessId, isMain: n.isMain, phase: n.manager.snapshot().phase, port: n.port, webhookPort: n.webhookPort, dedicatedNumber: d, accessType: d ? 'dedicated' : 'any', linkedNumber: n.manager.snapshot().linkedNumber || null }; };
const list = () => all().map(describe);
const businesses = () => db.businesses.map((b) => ({ ...b, numbers: db.numbers.filter((n) => n.businessId === b.id).map((n) => n.id) }));

function nextPort(key, base) {
  const used = new Set(db.numbers.map((n) => n[key]).filter(Boolean));
  let p = base + 1;
  while (used.has(p)) p++;
  return p;
}

/** register a new number (it starts stopped; the user starts it and scans its QR code) */
/** '' = any number; otherwise the digits incl. country code. Uses the Settings phone rules, but also accepts +<country code>... */
function parseDedicated(input) {
  const raw = String(input === undefined || input === null ? '' : input).trim();
  if (!raw) return { ok: true, number: '' };
  const r = phone.normalizeNumber(raw);
  if (r.ok) return { ok: true, number: r.number };
  const d = raw.replace(/\D/g, '');
  if (/^(\+|00)/.test(raw) && d.length >= 8 && d.length <= 15) return { ok: true, number: d.replace(/^00/, '') };
  return { ok: false, error: 'WhatsApp number: ' + r.error };
}

function setDedicated(id, input) {
  const rec = db.numbers.find((r) => r.id === id);
  if (!rec) return { ok: false, error: 'Unknown number.' };
  const p = parseDedicated(input);
  if (!p.ok) return p;
  rec.dedicatedNumber = p.number;
  save();
  const n = get(id);
  if (n) { n.manager.checkDedicatedNumber && n.manager.checkDedicatedNumber(); }
  return { ok: true, dedicatedNumber: p.number, accessType: p.number ? 'dedicated' : 'any' };
}

function add({ id, label, businessId = 'default', dedicatedNumber = '' }) {
  const ded = parseDedicated(dedicatedNumber);
  if (!ded.ok) return ded;
  id = String(id || '').trim().toLowerCase();
  label = String(label || '').trim().slice(0, 60) || id;
  if (!ID_RE.test(id)) return { ok: false, error: 'Number id: 1-24 letters (a-z), digits or "-", starting with a letter or digit.' };
  if (db.numbers.some((n) => n.id === id) || fs.existsSync(path.join(SESSIONS, id))) return { ok: false, error: `A number with id "${id}" already exists.` };
  if (!db.businesses.some((b) => b.id === businessId)) return { ok: false, error: 'Unknown business.' };
  const main = get('main');
  const rec = { id, businessId, label, port: nextPort('port', Math.max(main.port, ...db.numbers.map((n) => n.port || 0))), webhookPort: nextPort('webhookPort', Math.max(main.webhookPort, ...db.numbers.map((n) => n.webhookPort || 0))), apiKeys: [], outbound: [], licenseKey: '', clientAccess: null, dedicatedNumber: ded.number };
  db.numbers.push(rec);
  save();
  live.set(id, build(rec));
  logger.milestone('platform', 'number.added', `"${id}" on ports ${rec.port}/${rec.webhookPort}`, 'info');
  return { ok: true, number: describe(live.get(id)) };
}

/** forget a number: its processes are stopped and its folder is renamed (not deleted) */
async function remove(id) {
  if (id === 'main') return { ok: false, error: 'The main number cannot be removed.' };
  const n = get(id);
  if (!n || !db.numbers.some((r) => r.id === id)) return { ok: false, error: 'Unknown number.' };
  await n.webhook.stop('platform'); await n.manager.stop('platform'); await n.manager.shutdown();
  n.chats.flush(); n.contacts.flush();
  db.numbers = db.numbers.filter((r) => r.id !== id);
  live.delete(id);
  save();
  reindexKeys();
  try { fs.renameSync(path.join(SESSIONS, id), path.join(SESSIONS, `_removed-${id}-${Date.now()}`)); } catch { /* folder never created */ }
  return { ok: true };
}

function rename(id, label) {
  const rec = db.numbers.find((r) => r.id === id);
  if (!rec) return { ok: false, error: 'Unknown number.' };
  rec.label = String(label || '').trim().slice(0, 60) || rec.id;
  get(id).label = rec.label;
  save();
  return { ok: true };
}

// ---------------------------------------------------------------- API keys ----
// A key authenticates a request to the public API (/v1/...) as belonging to one number.
// Only its sha256 hash is ever stored; the raw value is returned once, at creation.

function apiKeyAdd(numberId, label) {
  const rec = db.numbers.find((r) => r.id === numberId);
  if (!rec) return { ok: false, error: 'Unknown number.' };
  const raw = 'wacp_' + crypto.randomBytes(24).toString('hex');
  const key = { id: crypto.randomUUID(), label: String(label || '').trim().slice(0, 60) || 'API key', hash: hashKey(raw), createdAt: new Date().toISOString(), lastUsedAt: null };
  rec.apiKeys.push(key);
  save();
  reindexKeys();
  return { ok: true, key: raw, meta: { id: key.id, label: key.label, createdAt: key.createdAt, lastUsedAt: key.lastUsedAt } };
}

function apiKeyList(numberId) {
  const rec = db.numbers.find((r) => r.id === numberId);
  return (rec ? rec.apiKeys : []).map((k) => ({ id: k.id, label: k.label, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt }));
}

function apiKeyRevoke(numberId, keyId) {
  const rec = db.numbers.find((r) => r.id === numberId);
  if (!rec) return { ok: false, error: 'Unknown number.' };
  const before = rec.apiKeys.length;
  rec.apiKeys = rec.apiKeys.filter((k) => k.id !== keyId);
  if (rec.apiKeys.length === before) return { ok: false, error: 'Unknown API key.' };
  save();
  reindexKeys();
  return { ok: true };
}

/** look up which number a raw API key belongs to (also records last-used time); null when unknown/revoked */
function findByApiKey(raw) {
  const hit = keyIndex.get(hashKey(raw));
  if (!hit) return null;
  const rec = db.numbers.find((r) => r.id === hit.numberId);
  const key = rec && rec.apiKeys.find((k) => k.id === hit.keyId);
  if (!rec || !key) return null;
  key.lastUsedAt = new Date().toISOString();
  saveSoon(); // not a full rewrite of platform.json on every single API call
  return { number: get(hit.numberId), keyId: key.id, keyLabel: key.label };
}

// ------------------------------------------------------------ outbound webhooks ----
// A number can ask to be told, at a URL of its own, when a message arrives or a tick changes.
// Each registration has its own secret; deliveries are signed, never store what the far end replies.
const OUTBOUND_EVENTS = ['message.received', 'ack.changed', 'media.ready'];

function outboundAdd(numberId, { url, label, events }) {
  const rec = db.numbers.find((r) => r.id === numberId);
  if (!rec) return { ok: false, error: 'Unknown number.' };
  let parsed;
  try { parsed = new URL(String(url || '')); } catch { return { ok: false, error: 'Enter a valid URL, starting with http:// or https://.' }; }
  if (!/^https?:$/.test(parsed.protocol)) return { ok: false, error: 'The URL must start with http:// or https://.' };
  const ev = Array.isArray(events) && events.length ? events.filter((e) => OUTBOUND_EVENTS.includes(e)) : OUTBOUND_EVENTS.slice();
  if (!ev.length) return { ok: false, error: 'Choose at least one event to send.' };
  const hook = { id: crypto.randomUUID(), url: parsed.toString(), label: String(label || '').trim().slice(0, 60) || parsed.hostname, events: ev, secret: crypto.randomBytes(24).toString('hex'), enabled: true, createdAt: new Date().toISOString(), lastStatus: null, lastAt: null };
  rec.outbound.push(hook);
  save();
  return { ok: true, hook };
}

function outboundList(numberId) {
  const rec = db.numbers.find((r) => r.id === numberId);
  return rec ? rec.outbound : [];
}

function outboundRemove(numberId, hookId) {
  const rec = db.numbers.find((r) => r.id === numberId);
  if (!rec) return { ok: false, error: 'Unknown number.' };
  const before = rec.outbound.length;
  rec.outbound = rec.outbound.filter((h) => h.id !== hookId);
  if (rec.outbound.length === before) return { ok: false, error: 'Unknown webhook.' };
  save();
  return { ok: true };
}

function outboundNote(numberId, hookId, status) {
  const rec = db.numbers.find((r) => r.id === numberId);
  const hook = rec && rec.outbound.find((h) => h.id === hookId);
  if (!hook) return;
  hook.lastStatus = status;
  hook.lastAt = new Date().toISOString();
  saveSoon();
}

// ----------------------------------------------------------------- licence ----
// open-wa (the Server) ties some features, and possibly sending itself, to a licence key bought from
// openwa.dev, one key per WhatsApp number (https://openwa.page.link/key). Stored per number, never echoed
// back to the browser once saved - same caution as the OpenWA API key.

function licenseInfo(numberId) {
  const rec = db.numbers.find((r) => r.id === numberId);
  if (!rec) return { ok: false, error: 'Unknown number.' };
  return { ok: true, configured: !!rec.licenseKey };
}

function licenseSet(numberId, key) {
  const rec = db.numbers.find((r) => r.id === numberId);
  if (!rec) return { ok: false, error: 'Unknown number.' };
  rec.licenseKey = String(key || '').trim();
  save();
  return { ok: true, configured: !!rec.licenseKey };
}

// ------------------------------------------------------------- client access ----
// A link a business hands to ITS OWN client: a restricted view of just that one
// number (Dashboard + Chat, plus App log / System log if enabled below). Unlike an
// API key, the raw value is kept (not just a hash) because the admin may need to
// re-copy/re-share the exact same link later - same trade-off already made for
// outbound webhook secrets, which also have to stay retrievable.
// hash both sides to a fixed length first, so a length mismatch can't be timed either
const safeEqualStr = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());

/** may this client start/stop/restart their own WhatsApp connection? (appconfig.js master switch + the admin's per-number tick) */
function serverControlAllowed(access) {
  if (!flags.CLIENT_SERVER_CONTROL_ALLOWED || !access) return false;
  return access.allowServerControl === undefined || access.allowServerControl === null ? !!flags.CLIENT_SERVER_CONTROL_DEFAULT : !!access.allowServerControl;
}

function clientAccessGet(numberId) {
  const rec = db.numbers.find((r) => r.id === numberId);
  return rec && rec.clientAccess ? { ...rec.clientAccess, allowServerControl: serverControlAllowed(rec.clientAccess), serverControlMaster: !!flags.CLIENT_SERVER_CONTROL_ALLOWED } : null;
}

function clientAccessGenerate(numberId) {
  const rec = db.numbers.find((r) => r.id === numberId);
  if (!rec) return { ok: false, error: 'Unknown number.' };
  const prev = rec.clientAccess;
  rec.clientAccess = {
    key: 'client_' + crypto.randomBytes(24).toString('hex'),
    appLog: prev ? prev.appLog : true,
    systemLog: prev ? prev.systemLog : true,
    // on by default (appconfig.js CLIENT_SERVER_CONTROL_DEFAULT): the client can start/stop their own
    // WhatsApp connection; the admin can untick it per number, or switch it off for everyone in appconfig.js
    allowServerControl: prev && prev.allowServerControl !== undefined ? prev.allowServerControl : !!flags.CLIENT_SERVER_CONTROL_DEFAULT,
    createdAt: new Date().toISOString(),
  };
  save();
  return { ok: true, access: rec.clientAccess };
}

function clientAccessRevoke(numberId) {
  const rec = db.numbers.find((r) => r.id === numberId);
  if (!rec) return { ok: false, error: 'Unknown number.' };
  rec.clientAccess = null;
  save();
  return { ok: true };
}

function clientAccessSetFlags(numberId, { appLog, systemLog, allowServerControl }) {
  const rec = db.numbers.find((r) => r.id === numberId);
  if (!rec || !rec.clientAccess) return { ok: false, error: 'No client link exists for this number yet - generate one first.' };
  if (appLog !== undefined) rec.clientAccess.appLog = !!appLog;
  if (systemLog !== undefined) rec.clientAccess.systemLog = !!systemLog;
  if (allowServerControl !== undefined) rec.clientAccess.allowServerControl = !!allowServerControl;
  save();
  return { ok: true, access: clientAccessGet(numberId) };
}

/** look up which number a raw client key belongs to; null when unknown/revoked */
function findByClientKey(raw) {
  if (!raw) return null;
  const rec = db.numbers.find((r) => r.clientAccess && r.clientAccess.key && safeEqualStr(r.clientAccess.key, raw));
  return rec ? { number: get(rec.id), access: { ...rec.clientAccess, allowServerControl: serverControlAllowed(rec.clientAccess) } } : null;
}

module.exports = {
  load, get, all, list, businesses, add, remove, rename, setDedicated, parseDedicated, ID_RE,
  apiKeyAdd, apiKeyList, apiKeyRevoke, findByApiKey,
  outboundAdd, outboundList, outboundRemove, outboundNote, OUTBOUND_EVENTS,
  licenseInfo, licenseSet,
  serverControlAllowed, clientAccessGet, clientAccessGenerate, clientAccessRevoke, clientAccessSetFlags, findByClientKey,
};