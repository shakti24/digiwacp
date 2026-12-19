'use strict';
/**
 * number.js - builds the "bundle" for ONE WhatsApp number: its own OpenWA process, webhook listener, chats,
 * contacts, pictures and App log, all under data/sessions/<id>/. Nothing here is shared with another number.
 * The System log (syslog.js) is shared but every entry is tagged with the number id.
 *
 * "main" is the number that existed before multi-number support: it keeps using the Settings values and .env keys.
 * Every other number gets its own port pair and keys derived (HMAC) from the master key, so nothing extra is stored.
 */
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

const APP_DIR = __dirname;
const SESSIONS = path.join(APP_DIR, 'data', 'sessions');
const derive = (master, label) => crypto.createHmac('sha256', String(master)).update(label).digest('hex').slice(0, 40);

function makeCtx(rec) {
  const isMain = rec.id === 'main';
  const ctx = { id: rec.id, label: rec.label, businessId: rec.businessId, isMain, appDir: APP_DIR, dir: path.join(SESSIONS, rec.id) };
  Object.defineProperty(ctx, 'licenseKey', { get: () => rec.licenseKey || '' }); // same `rec` object platform.js mutates in place, so a saved change is picked up at once
  const loop = (h) => (['0.0.0.0', '::', '*'].includes(h) ? '127.0.0.1' : h.includes(':') ? `[${h}]` : h);
  if (isMain) {
    // live getters: Settings changes apply without rebuilding the bundle
    Object.defineProperties(ctx, {
      baseUrl: { get: () => config.openwaBaseUrl() },
      port: { get: () => config.openwaPort() },
      webhookPort: { get: () => config.num('WEBHOOK_PORT') },
      sessionId: { get: () => { const s = config.get('OPENWA_SESSION_ID'); return /^[A-Za-z0-9_-]{1,40}$/.test(s) ? s : 'main'; } },
      workdir: { get: () => path.resolve(config.get('OPENWA_WORKDIR') || APP_DIR) },
      apiKey: { get: () => config.get('OPENWA_API_KEY') },
      secret: { get: () => config.get('WEBHOOK_SECRET') },
    });
    ctx.webhookTargetUrl = () => config.webhookTargetUrl();
    ctx.setupStatus = () => config.setupStatus();
  } else {
    const master = () => config.get('OPENWA_API_KEY');
    Object.assign(ctx, { port: rec.port, webhookPort: rec.webhookPort, sessionId: rec.id, workdir: path.join(ctx.dir, 'openwa'), baseUrl: `http://127.0.0.1:${rec.port}` });
    Object.defineProperties(ctx, {
      apiKey: { get: () => derive(master(), 'key:' + rec.id) },
      secret: { get: () => derive(master(), 'hook:' + rec.id) },
    });
    ctx.webhookTargetUrl = () => `http://${loop(config.get('WEBHOOK_HOST'))}:${rec.webhookPort}/webhook`;
    ctx.setupStatus = () => { const ok = String(master()).length >= 8 && !config.isPlaceholder(master()); return { ready: ok, missing: ok ? [] : [{ key: 'OPENWA_API_KEY', label: 'Server API key (master)' }] }; };
  }
  return ctx;
}

/** create every module of one number, wired together */
function build(rec) {
  const ctx = makeCtx(rec);
  ctx.activity = require('./activity')(ctx);
  ctx.chats = require('./chats')(ctx);
  ctx.contacts = require('./contacts')(ctx);
  ctx.media = require('./media')(ctx.dir);
  ctx.sender = require('./send')(ctx);
  ctx.manager = require('./manager')(ctx);
  ctx.webhook = require('./webhook')(ctx);
  return ctx;
}

module.exports = { build, SESSIONS };
