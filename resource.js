'use strict';
/**
 * resource.js - "is anybody looking?" bookkeeping, so background work can slow down when nobody is.
 *
 * The Dashboard (SSE stream) and the client page (polling) both count as watching. The public API
 * (/v1) and the WhatsApp traffic itself do NOT: messages keep flowing at full speed either way,
 * only the housekeeping (health polling, live state pushes) relaxes.
 */
const flags = require('./appconfig');

let sse = 0;
let lastHit = 0;

const sseOpened = () => { sse++; };
const sseClosed = () => { sse = Math.max(0, sse - 1); };
const touch = () => { lastHit = Date.now(); };
const watched = () => !flags.RESOURCE_SAVER || sse > 0 || Date.now() - lastHit < flags.WATCH_GRACE_MS;

/** how long the manager should wait before the next /health check */
function pollInterval(baseMs, phase) {
  if (!flags.RESOURCE_SAVER) return phase === 'stopped' ? Math.max(baseMs, 4000) : baseMs;
  const busy = ['starting', 'connecting', 'waiting_qr', 'stopping', 'disconnected', 'crashed'].includes(phase); // QR/login moments: stay quick
  if (busy) return baseMs;
  if (watched()) return phase === 'stopped' ? Math.max(baseMs, 4000) : Math.max(baseMs, 3000);
  return phase === 'stopped' ? flags.STOPPED_IDLE_POLL_MS : flags.IDLE_POLL_MS;
}

module.exports = { sseOpened, sseClosed, touch, watched, pollInterval, sseCount: () => sse };
