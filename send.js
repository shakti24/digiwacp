'use strict';
/**
 * send.js - reusable DigiCN WACP message sender.
 *
 *   const send = require('./send')(ctx);      // ctx = one WhatsApp number (see number.js)
 *   const result = await send.sendMessage({ to: '9876543210', message: 'Hello' });
 *
 * Rules:
 *   - sendMessage() NEVER throws. It always resolves to a result object, so every attempt
 *     (success or failure) can be saved to the chat history.
 *   - The API key comes from .env only and is never included in results.
 *   - No automatic retries: a retry after a timeout could send the same message twice.
 *   - Number rules live in phone.js; all settings live in config.js / .env.
 */
const crypto = require('crypto');
const config = require('./config');
const sharedSyslog = require('./syslog');
const { normalizeNumber } = require('./phone');

config.load();

module.exports = function create(ctx) {
  const media = ctx.media;
  const syslog = { add: (e) => sharedSyslog.add({ ...e, number: ctx.id }) };

  function getConfig() {
    // wa-automate Easy API: X-API-Key header, POST /api/messages/sendText {to, content}
    return {
      baseUrl: ctx.baseUrl,
      apiKey: ctx.apiKey,
      apiKeyHeader: 'X-API-Key',
      sendEndpoint: '/api/messages/sendText',
      timeoutMs: config.num('OPENWA_TIMEOUT_MS') || 15000,
      maxMessageLength: config.num('MAX_MESSAGE_LENGTH') || 4096,
    };
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function describeNetworkError(err, cfg) {
    if (err.name === 'AbortError') return { code: 'TIMEOUT', error: `The Server did not respond within ${cfg.timeoutMs} ms.` };
    const cause = err.cause && (err.cause.code || err.cause.message);
    if (cause === 'ECONNREFUSED') return { code: 'CONNECTION_REFUSED', error: `Cannot reach the Server at ${cfg.baseUrl}. Is it running?` };
    return { code: 'NETWORK_ERROR', error: `Network error: ${cause || err.message}` };
  }

  /** Every send attempt is written to the System log (request + response). */
  function logApi(result) {
    try {
      const bodies = config.bool('LOG_API_BODIES');
      const path = result.request ? result.request.url.replace(/^https?:\/\/[^/]+/, '') : '';
      if (result.request) {
        syslog.add({ source: 'api', type: 'send.request', ts: result.timestamp, chatId: result.chatId,
          message: `POST ${path} → ${result.chatId}`, data: bodies ? { body: result.request.body } : undefined });
      }
      syslog.add({
        source: 'api', type: 'send.response', level: result.ok ? 'info' : 'error', chatId: result.chatId,
        message: result.ok
          ? `Accepted (HTTP ${result.httpStatus}, ${result.durationMs} ms)${result.messageId ? ' · id ' + result.messageId.split('_').pop() : ''}`
          : `Failed${result.httpStatus ? ' (HTTP ' + result.httpStatus + ')' : ''} [${result.errorCode}]: ${result.error}`,
        data: bodies ? { httpStatus: result.httpStatus, response: result.response } : undefined,
      });
    } catch { /* logging must never break sending */ }
  }

  // ---- Send queue: one line per number. Sends go out one at a time, at least SEND_GAP_MS apart.
  const waiting = [];
  let busy = false, lastHttpAt = 0, sentCount = 0;

  function queueStatus() {
    return { waiting: waiting.length + (busy ? 1 : 0), gapMs: config.num('SEND_GAP_MS'), max: config.num('SEND_QUEUE_MAX'), sent: sentCount };
  }

  /** run `work` when it is its turn; always resolves with a result object (never throws) */
  function queued(work, input, type) {
    return new Promise((resolve) => {
      if (waiting.length >= config.num('SEND_QUEUE_MAX')) {
        const r = { id: crypto.randomUUID(), ok: false, status: 'failed', timestamp: new Date().toISOString(), durationMs: 0, to: String((input && input.to) || ''), chatId: null,
          message: '', messageId: null, httpStatus: null, request: null, response: null, errorCode: 'QUEUE_FULL',
          error: `The send queue is full (${waiting.length} waiting). Try again in a moment.` };
        if (type) r.type = type;
        logApi(r);
        return resolve(r);
      }
      waiting.push({ work, resolve, queuedAt: Date.now() });
      pump();
    });
  }

  async function pump() {
    if (busy) return;
    busy = true;
    while (waiting.length) {
      const job = waiting.shift();
      const wait = lastHttpAt + config.num('SEND_GAP_MS') - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      let result;
      try { result = await job.work(); } catch (e) { result = { ok: false, status: 'failed', errorCode: 'INTERNAL', error: String(e && e.message || e), timestamp: new Date().toISOString() }; }
      if (result.request) lastHttpAt = Date.now(); // only real calls to the Server need spacing
      if (result.ok) sentCount++;
      result.queuedMs = Date.now() - job.queuedAt - (result.durationMs || 0);
      logApi(result);
      job.resolve(result);
    }
    busy = false;
  }

  /**
   * @param {{to: string, message: string}} input
   * @returns {Promise<object>} always resolves; check result.ok
   */
  async function sendMessage(input) {
    return queued(() => doSend(input || {}), input);
  }

  async function doSend({ to, message } = {}) {
    const cfg = getConfig();
    const started = Date.now();
    const result = {
      id: crypto.randomUUID(),
      ok: false,
      status: 'failed',
      timestamp: new Date().toISOString(),
      durationMs: 0,
      to: to === undefined ? '' : String(to),
      chatId: null,
      message: typeof message === 'string' ? message : '',
      messageId: null,
      httpStatus: null,
      request: null,
      response: null,
      errorCode: null,
      error: null,
    };
    const fail = (errorCode, error) => {
      result.errorCode = errorCode;
      result.error = error;
      result.durationMs = Date.now() - started;
      return result;
    };

    // 1. validate
    const num = normalizeNumber(to);
    if (!num.ok) return fail('INVALID_NUMBER', num.error);
    result.chatId = num.chatId;

    if (typeof message !== 'string' || !message.trim()) return fail('EMPTY_MESSAGE', 'Message cannot be empty.');
    if (message.length > cfg.maxMessageLength) return fail('MESSAGE_TOO_LONG', `Message exceeds ${cfg.maxMessageLength} characters.`);
    if (!cfg.apiKey || config.isPlaceholder(cfg.apiKey)) return fail('MISSING_API_KEY', 'Server API key is not set. Open Settings and set it.');

    // 2. build request
    const url = cfg.baseUrl + cfg.sendEndpoint;
    const body = { to: num.chatId, content: message };
    result.request = { url, body };

    // 3. call the Server and interpret the answer
    const call = await callApi(cfg, url, body, result, fail);
    if (call.failed) return call.failed;
    const r = call.reply;

    // reply: { success: true, data: "<messageId>" }
    if (r && typeof r === 'object') {
      const d = r.data;
      const candidate = (typeof d === 'string' && d) || (d && typeof d === 'object' && (d.id || d._serialized));
      if (typeof candidate === 'string') result.messageId = candidate;
    }

    result.ok = true;
    result.status = 'sent';
    result.durationMs = Date.now() - started;
    return result;
  }

  /** POST one JSON request to the Server and turn the answer into ok / a failure result. */
  async function callApi(cfg, url, body, result, fail) {
    let res;
    try {
      res = await fetchWithTimeout(
        url,
        { method: 'POST', headers: { 'Content-Type': 'application/json', [cfg.apiKeyHeader]: cfg.apiKey }, body: JSON.stringify(body) },
        cfg.timeoutMs
      );
    } catch (err) {
      const d = describeNetworkError(err, cfg);
      return { failed: fail(d.code, d.error) };
    }
    result.httpStatus = res.status;
    const raw = await res.text();
    let r;
    try { r = JSON.parse(raw); } catch { r = raw; }
    result.response = media.redact(r);
    const apiSaysFailure = r && typeof r === 'object' && r.success === false;
    if (res.status === 401 || res.status === 403) return { failed: fail('UNAUTHORIZED', 'The Server rejected the API key. Restart the Server after changing it.') };
    if (res.status === 503) return { failed: fail('SESSION_NOT_READY', 'WhatsApp session is not ready yet (HTTP 503). Open the Dashboard and scan the QR code.') };
    if (!res.ok || apiSaysFailure) {
      const detail = r && typeof r === 'object' ? r.error || r.message || JSON.stringify(media.redact(r)) : String(r || res.statusText);
      return { failed: fail('API_ERROR', `The Server returned an error (HTTP ${res.status}): ${detail}`) };
    }
    return { reply: r };
  }

  const messageIdOf = (r) => {
    if (!r || typeof r !== 'object') return null;
    const d = r.data;
    const c = (typeof d === 'string' && d) || (d && typeof d === 'object' && (d.id || d._serialized));
    return typeof c === 'string' ? c : null;
  };

  /**
   * Send a picture: POST /api/messages/sendImage  { to, file: <data URL>, filename, options: { caption } }
   * @param {{to: string, file: string, filename?: string, caption?: string}} input   file = "data:image/...;base64,..."
   */
  async function sendImage(input) {
    return queued(() => doSendImage(input || {}), input, 'image');
  }

  async function doSendImage({ to, file, filename, caption } = {}) {
    const cfg = getConfig();
    const started = Date.now();
    const result = { id: crypto.randomUUID(), ok: false, status: 'failed', timestamp: new Date().toISOString(), durationMs: 0, to: to === undefined ? '' : String(to),
      chatId: null, type: 'image', message: typeof caption === 'string' ? caption : '', messageId: null, httpStatus: null, request: null, response: null, errorCode: null, error: null };
    const fail = (errorCode, error) => { result.errorCode = errorCode; result.error = error; result.durationMs = Date.now() - started; return result; };

    const num = normalizeNumber(to);
    if (!num.ok) return fail('INVALID_NUMBER', num.error);
    result.chatId = num.chatId;
    if (num.chatId.endsWith('@g.us')) return fail('GROUP_NOT_SUPPORTED', 'Sending to groups is not supported.');
    if (!cfg.apiKey || config.isPlaceholder(cfg.apiKey)) return fail('MISSING_API_KEY', 'Server API key is not set. Open Settings and set it.');
    const cap = typeof caption === 'string' ? caption.trim() : '';
    if (cap.length > 1024) return fail('CAPTION_TOO_LONG', 'The caption can be at most 1024 characters.');

    const parsed = media.parseDataUrl(file);
    if (parsed.error) return fail('INVALID_IMAGE', parsed.error);
    const saved = media.saveBuffer(parsed.buf);          // checks type + size, and keeps a copy to show in the chat
    if (!saved.ok) return fail('INVALID_IMAGE', saved.error);
    result.media = { file: saved.file, mime: saved.mime, size: saved.size };

    const dataUrl = `data:${saved.mime};base64,${parsed.buf.toString('base64')}`; // always the real type, not the claimed one
    const safeName = String(filename || '').replace(/[^\w.\- ]+/g, '').slice(0, 80) || `image.${saved.file.split('.').pop()}`;
    const body = { to: num.chatId, file: dataUrl, filename: safeName, ...(cap ? { options: { caption: cap } } : {}) };
    const url = cfg.baseUrl + '/api/messages/sendImage';
    result.request = { url, body: media.redact(body) };

    const call = await callApi(cfg, url, body, result, fail);
    if (call.failed) return call.failed;
    result.messageId = messageIdOf(call.reply);
    result.ok = true;
    result.status = 'sent';
    result.durationMs = Date.now() - started;
    return result;
  }

  /**
   * Ask the Server for the full picture of a received message: POST /api/media/decrypt { message }
   * Resolves { ok, dataUrl?, request, response, httpStatus, error }.
   */
  async function decryptMedia(message) {
    const cfg = getConfig();
    const started = Date.now();
    const result = { ok: false, timestamp: new Date().toISOString(), durationMs: 0, httpStatus: null, request: null, response: null, error: null, dataUrl: null };
    const fail = (errorCode, error) => { result.errorCode = errorCode; result.error = error; result.durationMs = Date.now() - started; return result; };
    if (!cfg.apiKey || config.isPlaceholder(cfg.apiKey)) return fail('MISSING_API_KEY', 'Server API key is not set.');
    const url = cfg.baseUrl + '/api/media/decrypt';
    const body = { message };
    result.request = { url, body: media.redact(body) };
    const call = await callApi(cfg, url, body, result, fail);
    if (call.failed) return call.failed;
    const r = call.reply;
    const cand = [r, r && r.data, r && r.response, r && r.result].find((v) => typeof v === 'string' && v.startsWith('data:'));
    if (!cand) return fail('NO_MEDIA', 'The Server answered, but the reply holds no picture data.');
    result.dataUrl = cand;
    result.ok = true;
    result.durationMs = Date.now() - started;
    return result;
  }

  /** Quick health check: is the Server reachable and is WhatsApp connected? */
  async function checkConnection() {
    const cfg = getConfig();
    try {
      const res = await fetchWithTimeout(cfg.baseUrl + '/health', { method: 'GET' }, cfg.timeoutMs);
      const data = await res.json().catch(() => null);
      const ready = !!(data && data.connected === true && (!data.session || data.session.ready === true));
      return { ok: ready, httpStatus: res.status, ready, response: data };
    } catch (err) {
      return { ok: false, error: describeNetworkError(err, cfg).error };
    }
  }

  return { queueStatus, sendMessage, sendImage, decryptMedia, checkConnection, normalizeNumber, getConfig };
};
