'use strict';
/**
 * phone.js - mobile number rules (one place, easy to extend).
 *
 *   International mode OFF (default): users type the national number only, e.g. 9876543210.
 *       The default country code (91) is added automatically. Only that country is allowed.
 *       Forgiving input: "+91 98765 43210", "919876543210" and "09876543210" are all accepted.
 *   International mode ON: users type the full number with country code, e.g. 919876543210
 *       (a leading + or 00 is ignored). Any country, 8-15 digits.
 */
const config = require('./config');

function options() {
  return {
    international: config.bool('INTERNATIONAL_MODE'),
    countryCode: config.get('DEFAULT_COUNTRY_CODE').replace(/\D/g, '') || '91',
  };
}

const spaced = (n) => (n.length === 10 ? `${n.slice(0, 5)} ${n.slice(5)}` : n);

/** @returns {{ok:true, number:string, chatId:string, national?:string} | {ok:false, error:string}} */
function normalizeNumber(input, o = options()) {
  if (typeof input !== 'string' && typeof input !== 'number') return { ok: false, error: 'Mobile number is required.' };
  const text = String(input).trim();

  if (/^\d+@c\.us$/.test(text)) { // already a chat id (CLI / internal use)
    return { ok: true, number: text.split('@')[0], chatId: text };
  }

  let d = text.replace(/\D/g, '');

  if (o.international) {
    if (text.startsWith('00')) d = d.slice(2);
    if (d.length < 8 || d.length > 15) {
      return { ok: false, error: 'Enter the full number with country code, e.g. 919876543210.' };
    }
    return { ok: true, number: d, chatId: `${d}@c.us` };
  }

  // national mode
  const cc = o.countryCode;
  const withPlus = text.startsWith('+') || text.startsWith('00');
  if (withPlus) {
    if (d.startsWith('00')) d = d.slice(2);
    if (!d.startsWith(cc)) {
      return { ok: false, error: `Only +${cc} numbers are allowed. Turn on International mode in Settings to message other countries.` };
    }
    d = d.slice(cc.length);
  } else if (cc === '91' && d.length === 12 && d.startsWith('91')) {
    d = d.slice(2);
  }
  d = d.replace(/^0+/, ''); // trunk prefix, e.g. 09876543210

  const valid = cc === '91' ? /^[6-9]\d{9}$/.test(d) : /^\d{6,14}$/.test(d);
  if (!valid) {
    return {
      ok: false,
      error: cc === '91'
        ? 'Enter a valid 10-digit mobile number (without +91).'
        : `Enter a valid mobile number without the +${cc} country code.`,
    };
  }
  return { ok: true, number: cc + d, chatId: `${cc}${d}@c.us`, national: d };
}

/**
 * How a chat id is shown/grouped in the Dashboard.
 *   key       value used in the number box (national number when International mode is off)
 *   label     "+91 98765 43210"
 *   canReply  can the current mode send to this contact?
 */
function contactOf(chatId, o = options()) {
  const id = String(chatId || '');
  if (!/@c\.us$/.test(id)) return { key: id, label: id, local: false, group: /@g\.us$/.test(id), canReply: false };
  const num = id.split('@')[0];
  const cc = o.countryCode;
  let national = null;
  if (cc && num.startsWith(cc)) {
    const rest = num.slice(cc.length);
    if (cc === '91' ? /^[6-9]\d{9}$/.test(rest) : /^\d{6,14}$/.test(rest)) national = rest;
  }
  return {
    key: !o.international && national ? national : num,
    label: national ? `+${cc} ${spaced(national)}` : `+${num}`,
    local: !!national,
    group: false,
    canReply: o.international || !!national,
  };
}

/** What would be sent for this input? Used for the live "Will send to ..." hint. */
function preview(input) {
  const r = normalizeNumber(input);
  if (!r.ok) return r;
  const c = contactOf(r.chatId);
  return { ok: true, chatId: r.chatId, key: c.key, label: c.label };
}

module.exports = { normalizeNumber, contactOf, preview, options };
