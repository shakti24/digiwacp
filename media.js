'use strict';
/**
 * media.js - image files of the chat (data/media/<hash>.<ext>).
 *
 * Only JPEG, PNG, WebP and GIF are accepted, and the type is decided by the file's first bytes, never by the
 * name or the type the sender claims. Files are named after their content (so the same picture is stored once),
 * served only to a signed-in Dashboard user, and removed when no chat message refers to them any more.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function create(dir) {
  const DIR = path.join(dir, 'media');
  const MAX_BYTES = 8 * 1024 * 1024;
  const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
  const MIME_OF = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
  const NAME_RE = /^[a-f0-9]{24}\.(jpg|png|webp|gif)$/;

  /** what the first bytes say the file is (null = not an allowed image) */
  function sniff(buf) {
    if (buf.length < 12) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    const g = buf.subarray(0, 6).toString('latin1');
    if (g === 'GIF87a' || g === 'GIF89a') return 'image/gif';
    return null;
  }

  /** "data:image/png;base64,...."  ->  Buffer (or an error text) */
  function parseDataUrl(s) {
    const m = /^data:([\w/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(s || ''));
    if (!m) return { error: 'Not an image file.' };
    const buf = Buffer.from(m[2], 'base64');
    return { buf };
  }

  /** store a picture. Returns { ok, file, mime, size } or { ok:false, error } */
  function saveBuffer(buf) {
    if (!buf || !buf.length) return { ok: false, error: 'The image is empty.' };
    if (buf.length > MAX_BYTES) return { ok: false, error: `The image is larger than ${MAX_BYTES / 1024 / 1024} MB.` };
    const mime = sniff(buf);
    if (!mime) return { ok: false, error: 'Only JPEG, PNG, WebP or GIF pictures are supported.' };
    const file = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24) + '.' + TYPES[mime];
    fs.mkdirSync(DIR, { recursive: true });
    const target = path.join(DIR, file);
    if (!fs.existsSync(target)) {
      const tmp = target + '.tmp';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, target);
    }
    return { ok: true, file, mime, size: buf.length };
  }

  function saveDataUrl(s) {
    const p = parseDataUrl(s);
    return p.error ? { ok: false, error: p.error } : saveBuffer(p.buf);
  }

  /** absolute path of a stored file, or null when the name is not one of ours */
  function filePath(name) {
    return NAME_RE.test(String(name || '')) ? path.join(DIR, name) : null;
  }
  const mimeOf = (name) => MIME_OF[String(name).split('.').pop()] || 'application/octet-stream';

  /** the picture as a data URL (what the Server wants for sending) */
  function toDataUrl(name) {
    const p = filePath(name);
    return p && fs.existsSync(p) ? `data:${mimeOf(name)};base64,${fs.readFileSync(p).toString('base64')}` : null;
  }

  /** older WhatsApp payloads put a small base64 JPEG preview into `body` */
  function thumbFromBody(body) {
    if (typeof body !== 'string' || body.length < 200 || !body.startsWith('/9j/')) return null;
    const buf = Buffer.from(body, 'base64');
    return sniff(buf) === 'image/jpeg' ? buf : null;
  }

  /** delete files that no message refers to (and are older than an hour, so a file being saved is never removed) */
  function prune(referenced) {
    let n = 0;
    try {
      for (const f of fs.readdirSync(DIR)) {
        if (!NAME_RE.test(f) || referenced.has(f)) continue;
        const p = path.join(DIR, f);
        if (Date.now() - fs.statSync(p).mtimeMs < 3600 * 1000) continue;
        fs.unlinkSync(p); n++;
      }
    } catch { /* no media folder yet */ }
    return n;
  }

  /** for logs: never write picture bytes into a log, show their size instead */
  function redact(value, depth = 0) {
    if (typeof value === 'string') return (value.length > 1500 || value.startsWith('data:') || /^[A-Za-z0-9+\/=]{200,}$/.test(value)) ? `<${value.length} characters${value.startsWith('data:') ? ', picture data' : ''}>` : value;
    if (depth > 6 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v, depth + 1);
    return out;
  }

  return { MAX_BYTES, saveBuffer, saveDataUrl, parseDataUrl, filePath, mimeOf, toDataUrl, thumbFromBody, prune, redact, sniff };
};
