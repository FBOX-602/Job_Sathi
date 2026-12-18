'use strict';

const { tooMany } = require('./errors');

/**
 * Fixed-window rate limiter with a swappable store.
 *
 * The default MemoryStore is per-process: on serverless/multi-instance
 * deployments each instance counts independently, so limits are approximate.
 * Pass a shared store (Redis, Upstash…) with the same interface for strictness.
 */

class MemoryStore {
  constructor({ now = () => Date.now() } = {}) {
    this.buckets = new Map();
    this.now = now;
    this.lastSweep = this.now();
  }

  sweep(windowMs) {
    const now = this.now();
    if (now - this.lastSweep < Math.max(windowMs, 30_000)) return;
    this.lastSweep = now;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
  }

  hit(key, windowMs) {
    const now = this.now();
    this.sweep(windowMs);
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      const fresh = { count: 1, resetAt: now + windowMs };
      this.buckets.set(key, fresh);
      return { count: fresh.count, resetAt: fresh.resetAt };
    }
    existing.count += 1;
    return { count: existing.count, resetAt: existing.resetAt };
  }

  reset(key) {
    this.buckets.delete(key);
  }
}

function clientIp(req, { trustForwarded = true } = {}) {
  if (trustForwarded) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      return forwarded.split(',')[0].trim();
    }
    const realIp = req.headers['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * @param {object} options
 * @param {number} options.windowMs
 * @param {number} options.max
 * @param {string} options.name       Used in the bucket key + error message.
 * @param {(req)=>string} [options.keyGenerator]
 * @param {object} [options.store]
 * @param {boolean} [options.enabled]
 * @param {(req)=>boolean} [options.skip]  e.g. skip limiting in tests
 * @param {()=>number} [options.now]
 */
function createRateLimiter(options = {}) {
  const windowMs = Math.max(1000, options.windowMs || 60_000);
  const max = Math.max(1, options.max || 60);
  const name = options.name || 'default';
  const enabled = options.enabled !== false;
  const store = options.store || new MemoryStore({ now: options.now });
  const keyGenerator =
    options.keyGenerator ||
    ((req) => `${name}:${clientIp(req, { trustForwarded: options.trustForwarded !== false })}`);

  function middleware(req, res, next) {
    if (!enabled || options.skip?.(req)) return next();

    let key;
    try {
      key = keyGenerator(req);
    } catch {
      key = `${name}:unknown`;
    }

    const { count, resetAt } = store.hit(key, windowMs);
    const remaining = Math.max(0, max - count);
    const retryAfter = Math.max(0, Math.ceil((resetAt - Date.now()) / 1000));

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    if (remaining === 0) res.setHeader('Retry-After', String(retryAfter));

    if (count > max) {
      return next(tooMany('Too many requests. Please wait a moment and try again.', 'rate_limited'));
    }
    return next();
  }

  middleware.reset = (key) => store.reset(key);
  middleware.store = store;
  return middleware;
}

/** Limits that flip user-keyed bucketing on once a request is authenticated. */
function userOrIpKey(name) {
  return (req) =>
    req.user?.id ? `${name}:user:${req.user.id}` : `${name}:ip:${clientIp(req, { trustForwarded: true })}`;
}

module.exports = { createRateLimiter, MemoryStore, clientIp, userOrIpKey };
