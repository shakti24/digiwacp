// DigiCN WACP Server configuration (OpenWA / wa-automate Easy API)
//
// The Dashboard starts the Server with:  npx @open-wa/wa-automate --config wa.config.mjs
// and passes every value below through environment variables built from .env (secrets)
// and config.json (everything else), so normally you change values in the Dashboard (Settings).
//
// This file also works on its own: if the variables are not set it reads .env and config.json itself.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));

// ---- milestones: this file runs INSIDE the OpenWA process, so it reports its progress as one marker line on
// stdout; manager.js turns each marker into a milestone (admin "Milestones" tab) with this file:line. Admin only.
const flags = createRequire(import.meta.url)('./appconfig.js');
const MARK = '@@WACP_MILESTONE@@';
function ms(step, detail = '', status = 'ok') {
  if (!flags.MILESTONES_ENABLED) return;
  try {
    let loc = 'wa.config.mjs';
    if (flags.LOG_CALLER_LOCATION) {
      const frame = String(new Error().stack).split('\n')[2] || ''; // [0] Error  [1] ms()  [2] the line that called ms()
      const m = /(?:\(|\s)((?:file:\/\/)?[^()\s]*?):(\d+):\d+\)?\s*$/.exec(frame.trim());
      if (m) loc = `${path.basename(m[1])}:${m[2]}`;
    }
    console.log(`${MARK} ${JSON.stringify({ step, detail, status, loc })}`);
  } catch { /* progress reporting must never stop the Server */ }
}
ms('loaded', 'wa.config.mjs imported by OpenWA');

// ---- fallback: read .env (secrets) and config.json (settings) when started without the Dashboard
try {
  for (const raw of fs.readFileSync(path.join(here, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(raw);
    if (!m || raw.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, '$2');
  }
} catch { /* no .env */ }

let file = {};
try { file = JSON.parse(fs.readFileSync(path.join(here, 'config.json'), 'utf8')); } catch { /* no config.json */ }
const at = (p) => p.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), file);
const pick = (envKey, jsonPath, d = '') => {
  const e = (process.env[envKey] ?? '').trim();
  if (e) return e;
  const v = at(jsonPath);
  return v === undefined || v === null || v === '' ? d : String(v);
};
const flag = (envKey, jsonPath, d) => ['true', '1', 'yes', 'on'].includes(pick(envKey, jsonPath, d).toLowerCase());

const apiKey = (process.env.OPENWA_API_KEY ?? '').trim();
if (!apiKey) ms('env.read', 'OPENWA_API_KEY missing', 'fail');
if (!apiKey) throw new Error('OPENWA_API_KEY missing - start DigiCN WACP with start.bat (it creates it) or set it in .env');

let port = Number(pick('OPENWA_PORT', 'server.port'));
if (!port) {
  try { port = Number(new URL(pick('OPENWA_URL', 'server.url', 'http://127.0.0.1:8080')).port) || 8080; } catch { port = 8080; }
}

const webhookEnabled = flag('WEBHOOK_ENABLED', 'webhook.enabled', 'true');
const webhookSecret = (process.env.WEBHOOK_SECRET ?? '').trim();
if (webhookEnabled && !webhookSecret) ms('env.read', 'WEBHOOK_SECRET missing', 'fail');
if (webhookEnabled && !webhookSecret) throw new Error('WEBHOOK_SECRET missing - start DigiCN WACP with start.bat (it creates it) or set it in .env');

const eventsText = pick('WEBHOOK_EVENTS', 'webhook.events', 'message.received, ack.changed, session.logout, session.state.changed');
const events = eventsText.toLowerCase() === 'all' ? 'all' : eventsText.split(',').map((s) => s.trim()).filter(Boolean);

const wh = pick('WEBHOOK_HOST', 'webhook.host', '127.0.0.1');
const webhookHost = ['0.0.0.0', '::', '*', ''].includes(wh) ? '127.0.0.1' : wh;
const webhookUrl = pick('WEBHOOK_URL', 'x', '') || `http://${webhookHost}:${pick('WEBHOOK_PORT', 'webhook.port', '2786')}/webhook`;

ms('env.read', `session "${pick('OPENWA_SESSION_ID', 'server.sessionId', 'main')}", port ${port}, webhook ${webhookEnabled ? 'on' : 'off'}`);

const config = {
  sessionId: pick('OPENWA_SESSION_ID', 'server.sessionId', 'main'),
  // where the WhatsApp login file (<session>.data.json) is kept (an absolute folder given by the Dashboard)
  ...(process.env.OPENWA_SESSION_DIR ? { sessionDataPath: process.env.OPENWA_SESSION_DIR } : {}),
  host: pick('OPENWA_BIND_HOST', 'server.bindHost', '127.0.0.1'),
  port,
  apiKey,
};
// "auto"/"0.0.0.0" that the machine refused were already replaced by a working address in manager.js; "auto" means
// "leave the address out and let OpenWA/Node choose", which is what works on hosts that reject an explicit 0.0.0.0
if (['auto', '', '*'].includes(String(config.host).toLowerCase())) delete config.host;

// Lighter browser for the WhatsApp session (appconfig.js RESOURCE_SAVER + BROWSER_LIGHT_FLAGS): fewer background
// services and no GPU/audio work in the headless Chromium. None of these change what WhatsApp Web can do.
if (process.env.OPENWA_RESOURCE_SAVER === '1') {
  config.chromiumArgs = [
    '--disable-gpu', '--disable-dev-shm-usage', '--disable-extensions', '--disable-background-networking',
    '--disable-default-apps', '--disable-sync', '--disable-translate', '--mute-audio', '--no-first-run',
    '--disable-notifications', '--disable-component-update',
  ];
  config.disableSpins = true; // no animated console spinner redrawing the terminal
}

// OpenWA's own built-in dashboard (optional, off by default - the DigiCN WACP Dashboard replaces it)
if (flag('OPENWA_DASHBOARD', 'server.builtinDashboard', 'false')) {
  config.dashboard = true;
  config.dashboardPort = Number(pick('OPENWA_DASHBOARD_PORT', 'server.builtinDashboardPort', '3002'));
}

if (webhookEnabled) {
  config.plugins = ['@open-wa/integration-webhook'];
  config.pluginConfig = {
    webhook: {
      url: webhookUrl,
      events,
      headers: { 'X-Webhook-Secret': webhookSecret },
    },
  };
}

const licenseKey = (process.env.WA_LICENSE_KEY ?? '').trim();
if (licenseKey) config.licenseKey = licenseKey; // open-wa ties some features, and on some plans sending itself, to a
// licence per WhatsApp number (https://openwa.page.link/key); left out entirely when none is set, same as before

ms('config.built', `listen ${config.host || 'auto'}:${config.port}${config.plugins ? ', webhook plugin on' : ''}`);
ms('exported', 'configuration handed to OpenWA');
export default config;
