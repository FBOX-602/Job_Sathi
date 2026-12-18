'use strict';

const crypto = require('crypto');
const { getConfig } = require('./config');

/**
 * AES-256-GCM secret storage for application PINs / passwords.
 *
 * Format: enc:v1:<iv hex>:<auth tag hex>:<ciphertext hex>
 * A fresh random 96-bit IV is generated per message; the auth tag prevents
 * tampering. Keys must be 64 hex characters (32 bytes) in production; weaker
 * values are hashed with SHA-256 for backwards compatibility and reported as a
 * configuration warning at startup.
 */

const ALGO = 'aes-256-gcm';

function resolveRawKey(config = getConfig()) {
  const fromConfig = config?.crypto?.credentialKey;
  const raw = String(fromConfig || process.env.CREDENTIAL_ENCRYPTION_KEY || '').trim();
  return raw;
}

function isCredentialCryptoConfigured(config = getConfig()) {
  return Boolean(resolveRawKey(config));
}

function getKeyBuffer(config = getConfig()) {
  const raw = resolveRawKey(config);
  if (!raw) throw new Error('CREDENTIAL_ENCRYPTION_KEY is not configured on the server.');
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

function encryptSecret(plaintext, config = getConfig()) {
  const value = String(plaintext ?? '');
  if (!value) return '';
  const key = getKeyBuffer(config);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(encoded, config = getConfig()) {
  const raw = String(encoded ?? '');
  if (!raw) return '';
  const parts = raw.split(':');
  if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') {
    throw new Error('Invalid encrypted credential format.');
  }
  const [, , ivHex, tagHex, dataHex] = parts;
  const key = getKeyBuffer(config);
  const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
  return decrypted.toString('utf8');
}

module.exports = { ALGO, isCredentialCryptoConfigured, encryptSecret, decryptSecret, getKeyBuffer };
