'use strict';

const crypto = require('crypto');

/**
 * Server-side order identifiers.
 *
 * Format: JS-<year>-<10 uppercase hex chars>
 * Entropy: 5 random bytes (40 bits ≈ 1.1e12 values/year) — generated with
 * crypto.randomBytes, never from the browser and never from Math.random.
 */

const ORDER_ID_RE = /^JS-\d{4}-[0-9A-F]{10}$/;

function generateOrderId(options = {}) {
  const year = options.year || new Date().getFullYear();
  const random = options.random || crypto.randomBytes;
  let entropy = '';
  while (entropy.length < 10) {
    entropy += random(5).toString('hex').toUpperCase();
  }
  return `JS-${year}-${entropy.slice(0, 10)}`;
}

function isValidOrderId(value) {
  return typeof value === 'string' && ORDER_ID_RE.test(value);
}

/**
 * Generates an application code from a numeric sequence when available.
 * Falls back to a crypto-random suffix so collisions are effectively impossible.
 */
function generateApplicationCode({ sequence = null, year = new Date().getFullYear(), random = crypto.randomBytes } = {}) {
  if (Number.isInteger(sequence) && sequence > 0) {
    return `APP-${year}-${String(sequence).padStart(6, '0')}`;
  }
  const suffix = random(6).toString('hex').toUpperCase();
  return `APP-${year}-${suffix}`;
}

module.exports = { ORDER_ID_RE, generateOrderId, isValidOrderId, generateApplicationCode };
