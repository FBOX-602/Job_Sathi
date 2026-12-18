'use strict';

const { unauthorized, forbidden, unavailable } = require('./errors');

/**
 * Authentication / authorisation middleware.
 *
 * - requireAuth     : valid Supabase access token required.
 * - optionalAuth    : attaches req.user when a token is present, never rejects.
 * - requireAdmin    : authenticated AND listed in ADMIN_EMAILS (or the
 *                     admin_users table when the migration has been applied).
 * - requireCsrfSafe : rejects cross-site form posts (the API is JSON + bearer).
 */

function extractBearer(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : '';
}

function createAuth({ client, config, logger = console }) {
  if (!client) logger.warn?.('[auth] Supabase service-role client is not configured; authenticated routes will return 503.');

  async function loadUser(req) {
    const token = extractBearer(req);
    if (!token) return null;
    const { data, error } = await client.auth.getUser(token);
    if (error || !data?.user) return null;
    return data.user;
  }

  async function requireAuth(req, res, next) {
    try {
      if (!client) throw unavailable('Backend is not configured: SUPABASE_SERVICE_ROLE_KEY is missing.', 'backend_unavailable');
      const user = await loadUser(req);
      if (!user) throw unauthorized('Invalid or expired session token.', 'invalid_token');
      req.user = user;
      return next();
    } catch (err) {
      return next(err);
    }
  }

  async function optionalAuth(req, res, next) {
    if (!client) return next();
    try {
      const user = await loadUser(req);
      if (user) req.user = user;
    } catch {
      /* anonymous */
    }
    return next();
  }

  async function isAdminUser(user) {
    if (!user) return false;
    const email = String(user.email || '').toLowerCase();
    if (email && config.admin?.emails?.includes(email)) return true;

    // Optional DB-backed allowlist (supabase/migrations/…_security_hardening.sql)
    try {
      const { data, error } = await client
        .from('admin_users')
        .select('user_id')
        .eq('user_id', user.id)
        .maybeSingle();
      if (!error && data) return true;
    } catch {
      /* table not migrated yet — env allowlist only */
    }
    return false;
  }

  async function requireAdmin(req, res, next) {
    try {
      if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');
      const user = await loadUser(req);
      if (!user) throw unauthorized('Invalid or expired session token.', 'invalid_token');
      req.user = user;
      if (!(await isAdminUser(user))) throw forbidden('Administrator access is required.', 'admin_required');
      return next();
    } catch (err) {
      return next(err);
    }
  }

  /**
   * Origin of the request itself (honours a reverse proxy / Vercel).
   * Used so a deployment on an unlisted custom domain still works: a request
   * from the same host is same-origin by definition and cannot be a CSRF.
   */
  function requestOrigin(req) {
    const host = req.headers['x-forwarded-host'] || req.headers.host || '';
    if (!host) return '';
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    return `${proto}://${String(host).split(',')[0].trim()}`;
  }

  /** Guard state-changing routes against cross-site form posts. */
  function requireSameOrigin(req, res, next) {
    const origin = req.headers.origin;
    if (!origin) return next(); // curl / server-to-server / same-origin navigations
    if (config.allowedOrigins.includes(origin)) return next();
    if (requestOrigin(req) === origin) return next();
    return next(forbidden('Cross-origin request blocked.', 'csrf_origin'));
  }

  return { requireAuth, optionalAuth, requireAdmin, requireSameOrigin, requestOrigin, isAdminUser, extractBearer, loadUser };
}

module.exports = { createAuth, extractBearer };
