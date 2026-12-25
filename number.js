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
const netutil = require('./netutil');
const logger = require('./logger');

const APP_DIR = __dirname;
const SESSIONS = path.join(APP_DIR, 'data', 'sessions');
const derive = (master, label) => crypto.createHmac('sha256', String(master)).update(label).digest('hex').slice(0, 40);

function makeCtx(rec) {
  const isMain = rec.id === 'main';
  const ctx = { id: rec.id, label: rec.label, businessId: rec.businessId, isMain, appDir: APP_DIR, dir: path.join(SESSIONS, rec.id) };
  // the WhatsApp login file (<session>.data.json) lives here: data/sessions/<id>/login - the same place whatever folder the Server runs in
  ctx.loginDir = path.join(ctx.dir, 'login');
  Object.defineProperty(ctx, 'licenseKey', { get: () => rec.licenseKey || '' }); // same `rec` object platform.js mutates in place, so a saved change is picked up at once

  // What the Server / Webhook ACTUALLY bound to, when the defined port or address was refused by the machine
  // (busy, reserved, not allowed, no 0.0.0.0...). null = nothing special, use the defined values. Set by
  // manager.js / webhook.js, read everywhere an address is built, so no URL ever needs to be typed or guessed.
  ctx.net = { server: null, webhook: null };
  // optional: this connection may only be linked to ONE WhatsApp number (digits with country code, '' = any number)
  ctx.dedicatedNumber = () => String(rec.dedicatedNumber || '');
  ctx.bindHost = () => config.get('OPENWA_BIND_HOST');

  const webhookHost = () => (ctx.net.webhook ? ctx.net.webhook.host : config.get('WEBHOOK_HOST'));
  ctx.webhookTargetUrl = () => `http://${netutil.connectHost(webhookHost())}:${ctx.webhookPort}/webhook`;

  if (isMain) {
    // live getters: Settings changes apply without rebuilding the bundle
    Object.defineProperties(ctx, {
      configuredPort: { get: () => config.openwaPort() },
      configuredWebhookPort: { get: () => config.num('WEBHOOK_PORT') },
      port: { get: () => (ctx.net.server ? ctx.net.server.port : config.openwaPort()) },
      baseUrl: { get: () => (ctx.net.server ? `http://${netutil.connectHost(ctx.net.server.host)}:${ctx.net.server.port}` : config.openwaBaseUrl()) },
      webhookPort: { get: () => (ctx.net.webhook ? ctx.net.webhook.port : config.num('WEBHOOK_PORT')) },
      sessionId: { get: () => { const s = config.get('OPENWA_SESSION_ID'); return /^[A-Za-z0-9_-]{1,40}$/.test(s) ? s : 'main'; } },
      workdir: { get: () => path.resolve(config.get('OPENWA_WORKDIR') || APP_DIR) },
      apiKey: { get: () => config.get('OPENWA_API_KEY') },
      secret: { get: () => config.get('WEBHOOK_SECRET') },
    });
    ctx.setupStatus = () => config.setupStatus();
  } else {
    const master = () => config.get('OPENWA_API_KEY');
    Object.assign(ctx, { sessionId: rec.id, workdir: path.join(ctx.dir, 'openwa') });
    Object.defineProperties(ctx, {
      configuredPort: { get: () => rec.port },
      configuredWebhookPort: { get: () => rec.webhookPort },
      port: { get: () => (ctx.net.server ? ctx.net.server.port : rec.port) },
      baseUrl: { get: () => `http://${ctx.net.server ? netutil.connectHost(ctx.net.server.host) : '127.0.0.1'}:${ctx.port}` },
      webhookPort: { get: () => (ctx.net.webhook ? ctx.net.webhook.port : rec.webhookPort) },
      apiKey: { get: () => derive(master(), 'key:' + rec.id) },
      secret: { get: () => derive(master(), 'hook:' + rec.id) },
    });
    ctx.setupStatus = () => { const ok = String(master()).length >= 8 && !config.isPlaceholder(master()); return { ready: ok, missing: ok ? [] : [{ key: 'OPENWA_API_KEY', label: 'Server API key (master)' }] }; };
  }
  return ctx;
}

/** create every module of one number, wired together */
function build(rec) {
  const ctx = makeCtx(rec);
  logger.milestone('platform', 'numbers.built', `number "${rec.id}" assembled`, 'info', { number: rec.id });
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
