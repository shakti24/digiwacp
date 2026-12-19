'use strict';
/**
 * outbound.js - delivers events to the URLs a number has registered (platform.outboundAdd), so an outside
 * system (a CRM, a website) is told when a WhatsApp message arrives or a tick changes, without polling.
 *
 * Delivery:
 *   - POST, JSON body { event, number, payload, timestamp }
 *   - header X-DigiCN-Signature: sha256=<hex HMAC of the raw body, keyed by the hook's own secret>
 *   - header X-DigiCN-Event, X-DigiCN-Delivery (a fresh id per attempt, same id on every retry of one delivery)
 *   - a non-2xx response or a network error is retried up to 4 times, with a growing pause (2s, 10s, 30s, 60s)
 *   - retries are in memory only: a restart drops anything still waiting, same as the send queue
 *   - every attempt is written to the System log (syslog), tagged with the number
 *
 * This module does not know about chats.js or platform.js directly - app.js calls `send()` when it sees
 * a chats.bus event, passing the hooks to try (platform.outboundList) and a callback to record the result.
 */
const https = require('https');
const http = require('http');
const crypto = require('crypto');

const BACKOFF_MS = [2000, 10000, 30000, 60000];
const TIMEOUT_MS = 8000;

function post(urlStr, body, headers) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(urlStr); } catch { return resolve({ ok: false, error: 'Bad URL' }); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers }, timeout: TIMEOUT_MS }, (res) => {
      res.resume(); // the far end's reply body is never read or stored
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'Timed out' }); });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.end(body);
  });
}

/**
 * Deliver one event to one hook, retrying on failure. Resolves once it either succeeds or gives up;
 * does not throw. `onAttempt({ok,status,error,attempt})` is called after every try, for logging.
 */
async function deliver(hook, numberId, event, payload, onAttempt) {
  const deliveryId = crypto.randomUUID();
  const body = JSON.stringify({ event, number: numberId, payload, timestamp: new Date().toISOString() });
  const sig = 'sha256=' + crypto.createHmac('sha256', hook.secret).update(body).digest('hex');
  const headers = { 'X-DigiCN-Event': event, 'X-DigiCN-Delivery': deliveryId, 'X-DigiCN-Signature': sig };
  for (let attempt = 1; attempt <= BACKOFF_MS.length + 1; attempt++) {
    const r = await post(hook.url, body, headers);
    if (onAttempt) onAttempt({ ...r, attempt, deliveryId });
    if (r.ok) return r;
    if (attempt <= BACKOFF_MS.length) await new Promise((res) => setTimeout(res, BACKOFF_MS[attempt - 1]));
  }
  return { ok: false, error: 'gave up after ' + (BACKOFF_MS.length + 1) + ' attempts' };
}

module.exports = { deliver };
