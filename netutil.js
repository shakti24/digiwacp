'use strict';
/**
 * netutil.js - addresses and ports that survive real-world servers.
 *
 *  - connectHost()     the address to CONNECT to for a given bind address (0.0.0.0 / :: / "auto" -> 127.0.0.1).
 *                      You can bind 0.0.0.0, but you can never connect to it (Windows/Chrome: ERR_ADDRESS_INVALID).
 *  - listenWithFallback()  listen on host:port, and when the server refuses, fall back step by step:
 *        address:  0.0.0.0 -> :: -> (Node default) -> 127.0.0.1      (EADDRNOTAVAIL, EAFNOSUPPORT, EINVAL, EPERM...)
 *        port:     defined port -> next ports -> any free port        (EADDRINUSE, EACCES: busy, reserved or not allowed)
 *  - findBind()        the same search for a program we start but cannot control (OpenWA): probe, then pass the result on.
 *  - platformPort()    the port a hosting platform assigns through PORT (a number, or a named pipe on iisnode).
 *  - publicOrigin()    http(s)://domain[:port][/prefix] exactly as the visitor reached us - no URL setting needed.
 */
const net = require('net');
const flags = require('./appconfig');

const WILDCARD = new Set(['', '0.0.0.0', '::', '*', 'auto']);
const isWildcard = (h) => h === undefined || h === null || WILDCARD.has(String(h).trim().toLowerCase());
const isLoopbackHost = (h) => ['127.0.0.1', 'localhost', '::1'].includes(String(h || '').trim().toLowerCase());
const bracket = (h) => (String(h).includes(':') && !String(h).startsWith('[') ? `[${h}]` : String(h));

/** the address other code on this machine should use to reach something bound to `bindHost` */
function connectHost(bindHost) {
  if (isWildcard(bindHost)) return '127.0.0.1';
  return bracket(bindHost);
}

/** a host to show people in console messages / the browser to open (wildcard -> localhost) */
const displayHost = (bindHost) => (isWildcard(bindHost) ? 'localhost' : bracket(bindHost));

/** ordered list of addresses to try; `undefined` means "let Node choose" (:: with IPv4 fallback) */
function hostCandidates(host) {
  const h = host === undefined || host === null ? '' : String(host).trim().toLowerCase();
  const first = h === '' || h === 'auto' ? undefined : h === '*' ? '0.0.0.0' : h;
  if (!flags.BIND_FALLBACK) return [first];
  let list;
  if (isWildcard(h)) list = [first, ...['0.0.0.0', '::', undefined].filter((x) => x !== first), '127.0.0.1'];
  else list = [first, '127.0.0.1']; // a specific address: never widen it to "everywhere", only narrow it
  return list.filter((x, i) => list.indexOf(x) === i);
}

const HOST_LEVEL = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EINVAL', 'EPERM', 'ENOTFOUND', 'EAI_AGAIN', 'EPROTONOSUPPORT']);
const PORT_LEVEL = new Set(['EADDRINUSE', 'EACCES']);

function portCandidates(port) {
  const out = [port];
  if (!flags.PORT_FALLBACK || !port) return out;
  for (let i = 1; i <= flags.PORT_SCAN_RANGE && port + i <= 65535; i++) out.push(port + i);
  if (flags.PORT_FALLBACK_RANDOM) out.push(0);
  return out;
}

function tryListen(server, host, port) {
  return new Promise((resolve) => {
    const onError = (err) => { server.removeListener('listening', onOk); resolve({ ok: false, code: err.code || 'UNKNOWN', message: err.message }); };
    const onOk = () => { server.removeListener('error', onError); resolve({ ok: true }); };
    server.once('error', onError);
    server.once('listening', onOk);
    try { if (host === undefined) server.listen(port); else server.listen(port, host); }
    catch (e) { server.removeListener('error', onError); server.removeListener('listening', onOk); resolve({ ok: false, code: e.code || 'UNKNOWN', message: e.message }); }
  });
}

/**
 * Listen with fallbacks. opts: { host, port, strict }
 *  strict = true: the port is dictated by a platform (PORT) - never change it, only the address may change.
 * Resolves { ok, host, port, requestedHost, requestedPort, fellBack, attempts } or { ok:false, error, attempts }.
 * `port` may also be a named-pipe string (iisnode); then no host/port search is done.
 */
async function listenWithFallback(server, { host, port, strict = false }) {
  const attempts = [];
  if (typeof port === 'string' && !/^\d+$/.test(port)) { // named pipe / unix socket
    const r = await tryListen(server, undefined, port);
    attempts.push({ host: 'pipe', port, ok: r.ok, code: r.code });
    return r.ok ? { ok: true, host: 'pipe', port, pipe: true, requestedHost: host, requestedPort: port, fellBack: false, attempts } : { ok: false, error: r.message, attempts };
  }
  const want = Number(port);
  const ports = strict ? [want] : portCandidates(want);
  for (const h of hostCandidates(host)) {
    let denied = 0;
    for (const p of ports) {
      const r = await tryListen(server, h, p);
      attempts.push({ host: h === undefined ? '(default)' : h, port: p, ok: r.ok, code: r.code });
      if (r.ok) {
        const addr = server.address();
        const realPort = addr && typeof addr === 'object' ? addr.port : p;
        const realHost = h === undefined ? (addr && addr.address) || h : h;
        return { ok: true, host: h === undefined ? 'auto' : h, boundAddress: realHost, port: realPort, requestedHost: host, requestedPort: want, fellBack: realPort !== want || (h !== undefined ? String(h).toLowerCase() : 'auto') !== (String(host || 'auto').toLowerCase() === '*' ? '0.0.0.0' : String(host || 'auto').toLowerCase()), attempts };
      }
      if (HOST_LEVEL.has(r.code)) break;                 // this address is the problem -> next address
      if (r.code === 'EACCES' && ++denied >= 4) break;   // every port denied: the address itself is forbidden -> next address
      if (!PORT_LEVEL.has(r.code)) break;                // unknown failure: don't hammer, move on
    }
    // every port we were allowed to try is simply busy: another address will not help, stop here
    const lastTry = attempts[attempts.length - 1];
    if (lastTry && lastTry.code === 'EADDRINUSE') break;
  }
  const last = attempts[attempts.length - 1] || {};
  return { ok: false, error: `Could not listen on ${host || 'auto'}:${want} (${last.code || 'no attempt'}); tried ${attempts.length} combination(s).`, attempts };
}

/** the same search without keeping the socket: for a child program that does its own listening */
async function findBind({ host, port }) {
  const probe = net.createServer();
  const r = await listenWithFallback(probe, { host, port });
  if (r.ok) await new Promise((res) => probe.close(() => res()));
  return r;
}

/** the port a hosting platform hands us, or null. Numeric string -> number; anything else is a named pipe. */
function platformPort() {
  if (!flags.USE_PLATFORM_PORT) return null;
  const raw = process.env.PORT || process.env.WEBSITES_PORT || '';
  if (!String(raw).trim()) return null;
  const v = String(raw).trim();
  return /^\d+$/.test(v) ? { port: Number(v), pipe: false, name: process.env.PORT ? 'PORT' : 'WEBSITES_PORT' } : { port: v, pipe: true, name: 'PORT' };
}

const first = (v) => String(Array.isArray(v) ? v[0] : v || '').split(',')[0].trim();

/** http(s)://host[:port][/prefix] as the visitor reached us (behind a proxy too) - no configured URL needed */
function publicOrigin(req, fallbackPort) {
  const h = req.headers || {};
  const trust = flags.TRUST_PROXY;
  const protoRaw = (trust && first(h['x-forwarded-proto'])) || (req.socket && req.socket.encrypted ? 'https' : 'http');
  const proto = /^https?$/.test(protoRaw) ? protoRaw : 'http';
  let host = (trust && first(h['x-forwarded-host'])) || first(h.host) || `localhost:${fallbackPort}`;
  if (!/^[A-Za-z0-9.\-:\[\]]{1,255}$/.test(host)) host = `localhost:${fallbackPort}`;
  let prefix = (trust && first(h['x-forwarded-prefix'])) || flags.BASE_PATH || '';
  prefix = /^\/[\w./-]*$/.test(prefix) ? prefix.replace(/\/+$/, '') : '';
  return `${proto}://${host}${prefix}`;
}

module.exports = { isWildcard, isLoopbackHost, connectHost, displayHost, hostCandidates, listenWithFallback, findBind, platformPort, publicOrigin, bracket };
