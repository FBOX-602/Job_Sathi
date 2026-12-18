'use strict';

/** Shared input validation/normalisation helpers. Pure functions — unit tested. */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLOT_KEY_RE = /^[a-z0-9_]{2,64}$/;
const ORDER_ID_RE = /^JS-\d{4}-[0-9A-F]{10}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function asString(value, maxLength = 500, { trim = true } = {}) {
  if (value === null || value === undefined) return '';
  let str = typeof value === 'string' ? value : String(value);
  if (trim) str = str.trim();
  return str.slice(0, maxLength);
}

function asInteger(value, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, fallback = null } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.round(num);
  if (rounded < min || rounded > max) return fallback;
  return rounded;
}

/**
 * Normalise a mobile-money transaction id.
 * Uppercase, strip whitespace/dashes, keep alphanumerics only.
 * This makes duplicate detection reliable and removes ILIKE wildcard injection.
 */
function normalizeTrxId(value) {
  const raw = asString(value, 120).toUpperCase();
  const cleaned = raw.replace(/[^A-Z0-9]/g, '');
  return cleaned.length >= 6 && cleaned.length <= 64 ? cleaned : '';
}

/**
 * Canonicalise a phone number for rate limiting / duplicate limits.
 * Bangladeshi numbers are stored in whatever format the customer typed, so
 * "+880 1581-503522", "8801581503522" and "01581503522" must collide.
 */
function normalizePhone(value) {
  const raw = asString(value, 40);
  let digits = raw.replace(/[^\d]/g, '');
  if (digits.length < 6) return '';
  if (digits.startsWith('880')) digits = `0${digits.slice(3)}`;
  else if (digits.length === 10 && digits.startsWith('1')) digits = `0${digits}`;
  return digits.slice(-15);
}

function isEmail(value) {
  const str = asString(value, 254);
  return EMAIL_RE.test(str);
}

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isSlotKey(value) {
  return typeof value === 'string' && SLOT_KEY_RE.test(value);
}

function isOrderId(value) {
  return typeof value === 'string' && ORDER_ID_RE.test(value);
}

function normalizeIdempotencyKey(value) {
  const raw = asString(value, 200);
  if (!raw) return '';
  return IDEMPOTENCY_KEY_RE.test(raw) ? raw : '';
}

function sanitizeFileName(name) {
  const path = require('path');
  const base = path.basename(String(name || 'document')).replace(/[^a-zA-Z0-9._-]/g, '_');
  const cleaned = base.replace(/^\.+/, '').slice(0, 120);
  return cleaned || 'document';
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Pick only allowlisted keys from an object (prevents mass-assignment). */
function pick(source, keys) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
  }
  return out;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

module.exports = {
  EMAIL_RE,
  UUID_RE,
  SLOT_KEY_RE,
  ORDER_ID_RE,
  IDEMPOTENCY_KEY_RE,
  asString,
  asInteger,
  normalizeTrxId,
  normalizePhone,
  isEmail,
  isUuid,
  isSlotKey,
  isOrderId,
  normalizeIdempotencyKey,
  sanitizeFileName,
  escapeHtml,
  pick,
  isPlainObject
};
