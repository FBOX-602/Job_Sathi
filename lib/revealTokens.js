'use strict';

const crypto = require('crypto');

/**
 * Short-lived, single-use tokens that authorise one credential reveal.
 *
 * The store is in-memory: with multiple instances a token is only valid on the
 * instance that issued it. For multi-instance deployments back this with Redis
 * (same interface) or issue the token as a signed JWT instead.
 */

class RevealTokenStore {
  constructor({ now = () => Date.now(), ttlSeconds = 120 } = {}) {
    this.tokens = new Map();
    this.now = now;
    this.ttlMs = ttlSeconds * 1000;
    this.graceMs = 5 * 60 * 1000;
  }

  sweep() {
    const now = this.now();
    // Keep recently-expired entries so `consume` can answer "expired" instead of
    // "invalid" — clearer for users and for audit logs.
    for (const [token, entry] of this.tokens) {
      if (entry.expiresAt + this.graceMs <= now) this.tokens.delete(token);
    }
  }

  issue({ userId, applicationId }) {
    this.sweep();
    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = this.now() + this.ttlMs;
    this.tokens.set(token, { userId, applicationId, expiresAt });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Consumes the token: a token can only ever be used once. */
  consume(token, { userId, applicationId }) {
    this.sweep();
    const entry = this.tokens.get(token);
    if (!entry) return { ok: false, reason: 'invalid' };
    if (entry.expiresAt <= this.now()) {
      this.tokens.delete(token);
      return { ok: false, reason: 'expired' };
    }
    if (entry.userId !== userId || entry.applicationId !== applicationId) {
      return { ok: false, reason: 'mismatch' };
    }
    this.tokens.delete(token);
    return { ok: true };
  }
}

module.exports = { RevealTokenStore };
