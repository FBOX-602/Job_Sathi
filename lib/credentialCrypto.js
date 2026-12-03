const crypto = require('crypto');

const ALGO = 'aes-256-gcm';

function getKeyBuffer() {
  const raw = String(process.env.CREDENTIAL_ENCRYPTION_KEY || '').trim();
  if (!raw) {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY is not configured on the server.');
  }
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

function isCredentialCryptoConfigured() {
  return Boolean(String(process.env.CREDENTIAL_ENCRYPTION_KEY || '').trim());
}

function encryptSecret(plaintext) {
  const value = String(plaintext ?? '');
  if (!value) return '';
  const key = getKeyBuffer();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(encoded) {
  const raw = String(encoded ?? '');
  if (!raw) return '';
  const parts = raw.split(':');
  if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') {
    throw new Error('Invalid encrypted credential format.');
  }
  const [, , ivHex, tagHex, dataHex] = parts;
  const key = getKeyBuffer();
  const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final()
  ]);
  return decrypted.toString('utf8');
}

module.exports = {
  isCredentialCryptoConfigured,
  encryptSecret,
  decryptSecret
};
