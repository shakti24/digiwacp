'use strict';
/**
 * appconfig.js - hand-edited ON/OFF switches and tuning constants for DigiCN WACP.
 *
 * Change a value, save, and restart the Dashboard (start.bat). Nothing here is shown in the Settings
 * page on purpose: these are developer/admin switches, not day-to-day settings.
 *
 * Every logging feature below is ADMIN-ONLY: the client view (/client, /clientapi/*) never receives
 * milestones, file paths, line numbers or stack traces, whatever these switches say.
 */
module.exports = Object.freeze({
  // ---------------------------------------------------------------- admin logging ----
  /** Milestone checkpoints for app.js / platform.js / manager.js / wa.config.mjs (admin "Milestones" tab). */
  MILESTONES_ENABLED: true,
  /** Add "file.js:line" (who triggered it) to every App-log / System-log / milestone entry. */
  LOG_CALLER_LOCATION: true,
  /** Colour-code the logs in the admin pages: App log = blue, System log = teal, Milestone = violet, Error = red. */
  LOG_COLOR_CODING: true,
  /** Record uncaught exceptions, unhandled promise rejections, request errors and the Server's error output. */
  LOG_CAPTURE_ERRORS: true,
  /** After an uncaught exception: log it, stop the Server cleanly, then exit (Node's recommended behaviour). */
  EXIT_ON_UNCAUGHT_EXCEPTION: true,

  // ---------------------------------------------------------------- client view ----
  /** Master switch: may a client start/stop/restart their OWN WhatsApp connection from the client page? */
  CLIENT_SERVER_CONTROL_ALLOWED: true,
  /** Default for client links that never had the option set (admin can still untick it per number). */
  CLIENT_SERVER_CONTROL_DEFAULT: true,

  /** Footer text shown at the bottom of the Dashboard and client pages. Set FOOTER_ENABLED false to hide it. */
  FOOTER_ENABLED: true,
  FOOTER_TEXT: 'DigiCN WACP - WhatsApp Control Panel',
  FOOTER_LINK: 'https://digicn.online',          // optional: makes FOOTER_TEXT a link, e.g. 'https://digicn.com'
  FOOTER_YEAR_FROM: 2025,   // shows "(c) 2025-<this year>"

  // ---------------------------------------------------------------- keep the WhatsApp login ----
  /** Keep the WhatsApp login across Stop/Start: stop gently, and keep a backup copy of the last good login file. */
  SESSION_KEEP: true,
  /** Stop gently first (lets WhatsApp Web save its login), force-close only if the Server does not exit in time. */
  GRACEFUL_STOP: true,
  /** How long (ms) to wait for the Server to exit by itself before it is force-closed. */
  GRACEFUL_STOP_MS: 10000,
  /** Pause (ms) before stopping a connected Server, so the latest login update is written to disk first. */
  STOP_SETTLE_MS: 2785,

  // ---------------------------------------------------------------- messages the other person deletes ----
  /**
   * What to do when the recipient/sender deletes a message ("delete for everyone"):
   *   'delete' = remove it from the chat here too (default)
   *   'mark'   = keep it, but show a red alert icon and "deleted by recipient"
   */
  DELETED_MESSAGE_MODE: 'delete',

  // ---------------------------------------------------------------- dedicated number ----
  /** Enforce a client's dedicated WhatsApp number: if a different number gets linked, the Server is stopped and the login removed. */
  ENFORCE_DEDICATED_NUMBER: true,

  // ---------------------------------------------------------------- terminal / logs ----
  /** Show the "Clear terminal" and "Clear saved logs" buttons in the admin Console / log pages. */
  LOG_CLEAR_ENABLED: true,

  // ---------------------------------------------------------------- ports ----
  /**
   * Ports are NOT fixed. Order of use: these overrides (when > 0) -> Settings page / config.json -> the PORT variable of
   * your host -> defaults 2785 / 2786 / 8080. If the chosen port is busy or refused, the next free one is used (PORT_FALLBACK).
   * 0 = do not override (use Settings / config.json).
   */
  PANEL_PORT: 0,     // the Dashboard + client page (default 2785)
  WEBHOOK_PORT: 0,   // the Webhook listener (default 2786)
  OPENWA_PORT: 0,    // the WhatsApp Server for the main number (default 8080)

  // ---------------------------------------------------------------- network ----
  /** If a port is taken or refused by the server, try the next ones (then an OS-chosen free port). */
  PORT_FALLBACK: true,
  /** How many ports after the defined one to try before asking the OS for any free port. */
  PORT_SCAN_RANGE: 25,
  /** Last resort after the scan: let the OS pick any free port (port 0). */
  PORT_FALLBACK_RANDOM: true,
  /** If binding 0.0.0.0 (or any address) fails, try the alternatives: "::", the Node default, then 127.0.0.1. */
  BIND_FALLBACK: true,
  /** Use the PORT / WEBSITES_PORT variable that hosting platforms (Plesk, Azure, Render, Heroku, iisnode...) provide. */
  USE_PLATFORM_PORT: true,
  /** Build client links from the address the browser used (Host / X-Forwarded-* from a reverse proxy). */
  TRUST_PROXY: true,
  /** Only if your proxy does NOT strip the prefix, e.g. '/wacp' for https://domain.com/wacp. Normally ''. */
  BASE_PATH: '',

  // ---------------------------------------------------------------- resources ----
  /** Master switch for everything below ("smart" resource use). Set false to get the old behaviour. */
  RESOURCE_SAVER: true,
  /** Server health check interval while nobody is looking at the Dashboard / client page. */
  IDLE_POLL_MS: 10000,
  /** Health check interval while the Server is stopped and nobody is watching. */
  STOPPED_IDLE_POLL_MS: 15000,
  /** How long after the last Dashboard/client request we still count someone as "watching". */
  WATCH_GRACE_MS: 30000,
  /** Save chats/contacts to disk after this quiet period (ms). Lower = safer, higher = fewer disk writes. */
  SAVE_DEBOUNCE_MS: 800,
  /** Log files are written in batches at most this often (ms). Errors are written at once. */
  LOG_FLUSH_MS: 500,
  /** Newest log entries kept in memory so the log pages do not re-read the whole file. */
  LOG_CACHE_ENTRIES: 1000,
  /** Chromium flags that cut browser memory/CPU for the WhatsApp session (see wa.config.mjs). */
  BROWSER_LIGHT_FLAGS: false, // off while the WhatsApp login-saving problem is being checked: extra Chromium flags are the first thing to rule out
  /** Optional cap (MB) for the Server's Node heap. 0 = no cap. Only raise it if the machine is really short of memory. */
  SERVER_MAX_OLD_SPACE_MB: 0,
});
