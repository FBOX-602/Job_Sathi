'use strict';

/**
 * Configuration is loaded from the environment and validated at startup.
 *
 * There are deliberately NO hardcoded fallbacks pointing at a real Supabase
 * project, Google Sheet, or folder: a misconfigured deployment must fail loudly
 * instead of silently talking to somebody else's data.
 */

const { ConfigError } = require('./errors');

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function toBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function toInt(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : fallback;
}

function toList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function isHexKey(value) {
  return /^[0-9a-fA-F]{64}$/.test(String(value || ''));
}

function loadConfig(env = process.env) {
  const nodeEnv = trimmed(env.NODE_ENV) || 'development';
  const isProduction = nodeEnv === 'production';
  const port = toInt(env.PORT, 3000);

  const origins = new Set(
    toList(env.ALLOWED_ORIGIN)
      .concat(env.VERCEL_URL ? [`https://${trimmed(env.VERCEL_URL)}`] : [])
      .concat(env.VERCEL_PROJECT_PRODUCTION_URL ? [`https://${trimmed(env.VERCEL_PROJECT_PRODUCTION_URL)}`] : [])
      .concat([`http://localhost:${port}`, `http://127.0.0.1:${port}`])
  );

  // Offline document converter (self-hosted FastAPI + Tesseract). Disabled
  // until a service URL is configured, so the UI hides itself on Vercel.
  const converterUrl = (trimmed(env.CONVERTER_SERVICE_URL) || '').replace(/\/+$/, '');
  const converterSecret = trimmed(env.CONVERTER_INTERNAL_SECRET);

  const adminEmails = toList(env.ADMIN_EMAILS || env.ADMIN_EMAIL)
    .map((email) => email.toLowerCase())
    .filter((email) => email.includes('@'));

  return Object.freeze({
    nodeEnv,
    isProduction,
    isTest: nodeEnv === 'test',
    port,
    host: trimmed(env.HOST) || '0.0.0.0',
    allowedOrigins: Object.freeze([...origins]),
    trustProxy: toBool(env.TRUST_PROXY, true),
    logLevel: trimmed(env.LOG_LEVEL) || (isProduction ? 'info' : 'debug'),

    supabase: Object.freeze({
      url: trimmed(env.SUPABASE_URL),
      anonKey: trimmed(env.SUPABASE_ANON_KEY),
      serviceRoleKey: trimmed(env.SUPABASE_SERVICE_ROLE_KEY)
    }),

    drive: Object.freeze({
      clientId: trimmed(env.GOOGLE_DRIVE_CLIENT_ID),
      clientSecret: trimmed(env.GOOGLE_DRIVE_CLIENT_SECRET),
      refreshToken: trimmed(env.GOOGLE_DRIVE_REFRESH_TOKEN),
      redirectUri: trimmed(env.GOOGLE_DRIVE_REDIRECT_URI) || 'http://localhost:3456/oauth2callback',
      rootFolderId: trimmed(env.GOOGLE_DRIVE_ROOT_FOLDER_ID)
    }),

    sheets: Object.freeze({
      enabled: toBool(env.ENABLE_GOOGLE_SHEETS, false),
      spreadsheetId: trimmed(env.GOOGLE_SHEET_ID),
      tab: trimmed(env.GOOGLE_SHEET_TAB) || 'Payment Submissions'
    }),

    crypto: Object.freeze({
      credentialKey: trimmed(env.CREDENTIAL_ENCRYPTION_KEY),
      credentialKeyIsHex: isHexKey(env.CREDENTIAL_ENCRYPTION_KEY),
      revealTokenTtlSeconds: Math.min(600, Math.max(30, toInt(env.CREDENTIAL_REVEAL_TTL_SECONDS, 120)))
    }),

    orders: Object.freeze({
      requireAuth: toBool(env.REQUIRE_AUTH_FOR_ORDERS, true),
      maxPendingPerUser: Math.max(1, toInt(env.MAX_PENDING_ORDERS_PER_USER, 10)),
      maxPerPhonePerDay: Math.max(1, toInt(env.MAX_ORDERS_PER_PHONE_PER_DAY, 5)),
      maxItemsPerOrder: Math.max(1, Math.min(50, toInt(env.MAX_ITEMS_PER_ORDER, 20)))
    }),

    uploads: Object.freeze({
      maxDocumentsPerUser: Math.max(1, toInt(env.MAX_DOCUMENTS_PER_USER, 40)),
      maxTotalBytesPerUser: Math.max(1, toInt(env.MAX_DOCUMENT_MB_PER_USER, 200)) * 1024 * 1024
    }),

    converter: Object.freeze({
      url: converterUrl,
      secret: converterSecret,
      enabled: toBool(env.CONVERTER_ENABLED, Boolean(converterUrl)) && Boolean(converterUrl),
      timeoutMs: Math.min(120000, Math.max(5000, toInt(env.CONVERTER_TIMEOUT_MS, 45000))),
      hourlyLimit: Math.max(1, toInt(env.CONVERTER_HOURLY_LIMIT, 30)),
      maxFiles: Math.max(1, Math.min(10, toInt(env.CONVERTER_MAX_FILES, 10))),
      maxBytes: Math.max(1, toInt(env.CONVERTER_MAX_MB, 5)) * 1024 * 1024
    }),

    admin: Object.freeze({ emails: Object.freeze(adminEmails) }),

    rateLimit: Object.freeze({
      enabled: toBool(env.RATE_LIMIT_ENABLED, true),
      trustForwardedFor: toBool(env.RATE_LIMIT_TRUST_FORWARDED_FOR, true)
    }),

    privacy: Object.freeze({
      policyVersion: trimmed(env.PRIVACY_POLICY_VERSION) || '2026-12-18',
      retentionDaysForRejectedDocs: Math.max(1, toInt(env.RETENTION_DAYS_REJECTED_DOCS, 90))
    })
  });
}

/**
 * Static validation of a loaded config.
 * Returns { errors, warnings } — callers decide whether errors are fatal.
 */
function validateConfig(config) {
  const errors = [];
  const warnings = [];

  if (!config.supabase.url) errors.push('SUPABASE_URL is required.');
  else if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(config.supabase.url) && !/^https?:\/\//i.test(config.supabase.url)) {
    errors.push('SUPABASE_URL must be a valid http(s) URL.');
  }

  if (!config.supabase.anonKey) errors.push('SUPABASE_ANON_KEY is required.');
  if (!config.supabase.serviceRoleKey) {
    errors.push('SUPABASE_SERVICE_ROLE_KEY is required (server-side only — never expose it to the browser).');
  }

  if (config.converter?.enabled && !config.converter.secret) {
    warnings.push('CONVERTER_INTERNAL_SECRET is not set: the document converter service is reachable without a shared secret.');
  }
  if (config.converter?.url && !config.converter.enabled) {
    warnings.push('CONVERTER_SERVICE_URL is set but the converter is disabled (CONVERTER_ENABLED=false).');
  }

  if (!config.crypto.credentialKey) {
    errors.push('CREDENTIAL_ENCRYPTION_KEY is required to store/read application PINs and passwords (64 hex chars).');
  } else if (!config.crypto.credentialKeyIsHex) {
    warnings.push(
      'CREDENTIAL_ENCRYPTION_KEY is not 64 hex characters; a SHA-256 derived key is used. Rotate to a 64-char hex key before production.'
    );
  }

  const driveParts = [config.drive.clientId, config.drive.clientSecret, config.drive.refreshToken];
  const driveConfigured = driveParts.every(Boolean);
  if (!driveConfigured && driveParts.some(Boolean)) {
    warnings.push('Google Drive is partially configured; document uploads stay disabled until all three values are set.');
  }

  if (config.sheets.enabled) {
    if (!config.sheets.spreadsheetId) errors.push('ENABLE_GOOGLE_SHEETS=true requires GOOGLE_SHEET_ID.');
    if (!driveConfigured) warnings.push('ENABLE_GOOGLE_SHEETS=true but Google OAuth credentials are incomplete; Sheets sync will fail.');
  }

  if (config.admin.emails.length === 0) {
    warnings.push('ADMIN_EMAILS is empty: admin endpoints (order status, review moderation, sheet sync) will be unusable.');
  }

  if (!config.orders.requireAuth) {
    warnings.push('REQUIRE_AUTH_FOR_ORDERS=false allows anonymous order creation. Only use this temporarily.');
  }

  if (config.allowedOrigins.length === 0) {
    warnings.push('ALLOWED_ORIGIN is empty: cross-origin requests will be rejected.');
  }

  return { errors, warnings };
}

/**
 * Throws when the configuration cannot run safely.
 * In production every error is fatal; outside production errors are still fatal
 * for the ones that break core functionality, but Drive/Sheets gaps are tolerated.
 */
function assertConfig(config, { strict = config.isProduction, logger = console } = {}) {
  const { errors, warnings } = validateConfig(config);

  for (const warning of warnings) logger.warn?.(`[config] ${warning}`);

  if (errors.length === 0) return { errors, warnings };

  // Outside production only the values needed to boot at all are fatal; the
  // credential vault key degrades to a warning so local UI work stays possible.
  const mandatory = strict ? errors : errors.filter((issue) => /SUPABASE_URL|SUPABASE_ANON_KEY/.test(issue));

  if (mandatory.length > 0) {
    throw new ConfigError(`Invalid server configuration:\n - ${mandatory.join('\n - ')}`, mandatory);
  }

  for (const issue of errors) logger.warn?.(`[config] ${issue}`);
  return { errors, warnings };
}

let cached = null;
/** Lazily loaded singleton for libraries that cannot receive config as an argument. */
function getConfig() {
  if (!cached) cached = loadConfig();
  return cached;
}

function resetConfigCache() {
  cached = null;
}

module.exports = {
  loadConfig,
  validateConfig,
  assertConfig,
  getConfig,
  resetConfigCache,
  isHexKey,
  toBool,
  toInt,
  toList
};
