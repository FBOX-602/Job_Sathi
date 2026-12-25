'use strict';

const path = require('path');
const fs = require('fs');
const express = require('express');
const helmet = require('helmet');

const { loadConfig, assertConfig } = require('./lib/config');
const { createLogger } = require('./lib/logger');
const { requestContext, errorHandler } = require('./lib/errors');
const { createAdminClient, createPublicClient } = require('./lib/supabase');
const { createAuth } = require('./lib/auth');
const { createRateLimiter, clientIp } = require('./lib/rateLimit');
const { RevealTokenStore } = require('./lib/revealTokens');
const driveModule = require('./lib/driveStorage');
const sheetsModule = require('./lib/sheetsStorage');
const { createDegradedApp } = require('./lib/degradedApp');
const { createPublicRoutes } = require('./routes/publicRoutes');
const { createAccountRoutes } = require('./routes/accountRoutes');
const { createOrderRoutes } = require('./routes/orderRoutes');
const { createAdminRoutes } = require('./routes/adminRoutes');
const { createAdminCircularRoutes, createCircularCronRoutes } = require('./routes/adminCircularRoutes');
const { createTeletalkRoutes, createTeletalkCronRoutes } = require('./routes/teletalkRoutes');
const { createProductRoutes, createAdminProductRoutes } = require('./routes/productRoutes');
const { createConverterRoutes } = require('./routes/converterRoutes');

const PUBLIC_FILES = new Set([
  '/',
  '/index.html',
  '/jobs.html',
  '/how-it-works.html',
  '/services.html',
  '/products.html',
  '/profile.html',
  '/admin-circulars.html',
  '/admin-teletalk.html',
  '/admin-products.html',
  '/admin-links.html',
  '/faq.html',
  '/privacy.html',
  '/terms.html',
  '/logo.svg',
  '/favicon.ico',
  '/style.css',
  '/script.js'
]);

const PUBLIC_JS_PREFIX = '/js/';

// In-browser OCR assets (tesseract.js): worker + WASM cores + language data.
// Served from the repo so the app never calls a CDN or a third-party OCR API.
const OCR_PREFIX = '/js/ocr/';
const OCR_ASSET_EXTENSIONS = /\.(js|wasm|gz)$/i;

// Brand artwork (logo, favicons, preloader icon). Flat folder, image files only.
const PUBLIC_ASSET_PREFIX = '/assets/brand/';
const PUBLIC_ASSET_EXTENSIONS = /\.(png|ico|svg|webp)$/i;

function isAllowedPublicPath(requestPath) {
  if (PUBLIC_FILES.has(requestPath)) return true;
  if (requestPath.startsWith(PUBLIC_JS_PREFIX) && requestPath.endsWith('.js')) {
    // Block traversal and nested directories beyond one level.
    return !requestPath.includes('..') && requestPath.split('/').length <= 4;
  }
  if (requestPath.startsWith(OCR_PREFIX) && OCR_ASSET_EXTENSIONS.test(requestPath)) {
    const rest = requestPath.slice(OCR_PREFIX.length);
    return rest.length > 0 && !rest.includes('..') && !rest.includes('/');
  }
  if (requestPath.startsWith(PUBLIC_ASSET_PREFIX) && PUBLIC_ASSET_EXTENSIONS.test(requestPath)) {
    // Single flat folder: no traversal, no nested directories.
    const rest = requestPath.slice(PUBLIC_ASSET_PREFIX.length);
    return rest.length > 0 && !rest.includes('..') && !rest.includes('/');
  }
  return false;
}

function buildContentSecurityPolicy(config) {
  const connect = ["'self'", 'https://*.supabase.co'];
  // Honour self-hosted / custom Supabase domains.
  try {
    if (config.supabase?.url) {
      const origin = new URL(config.supabase.url).origin;
      if (!connect.includes(origin)) connect.push(origin);
    }
  } catch {
    /* invalid URL is reported by config validation */
  }
  return {
    defaultSrc: ["'self'"],
    baseUri: ["'self'"],
    objectSrc: ["'none'"],
    frameAncestors: ["'none'"],
    formAction: ["'self'"],
    // 'wasm-unsafe-eval' lets the browser compile the local OCR engine.
    scriptSrc: ["'self'", "'wasm-unsafe-eval'", 'https://cdnjs.cloudflare.com'], // jsPDF/html2canvas for invoice export
    // tesseract.js runs inside a same-origin worker.
    workerSrc: ["'self'", 'blob:'],
    styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    fontSrc: ["'self'", 'https://fonts.gstatic.com'],
    // Product/Brand images: same origin, inline previews, and admin-supplied
    // https links (Supabase Storage public URLs included).
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    connectSrc: connect,
    ...(config.isProduction ? { upgradeInsecureRequests: [] } : {})
  };
}

function createApp(options = {}) {
  const config = options.config || loadConfig();
  const logger = options.logger || createLogger({ level: config.logLevel });
  assertConfig(config, { strict: options.strictConfig ?? config.isProduction, logger });

  const client = options.client !== undefined ? options.client : createAdminClient(config);
  // Public listings may fall back to the publishable key. The client is created
  // lazily by the route (never during boot) so a credential problem cannot take
  // the whole server down.
  const anonClient = options.anonClient !== undefined ? options.anonClient : options.client !== undefined ? client : undefined;
  const auth = createAuth({ client, config, logger });
  const revealTokens = options.revealTokens || new RevealTokenStore({ ttlSeconds: config.crypto.revealTokenTtlSeconds });

  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);

  app.use(requestContext(logger));

  app.use(
    helmet({
      contentSecurityPolicy: { useDefaults: false, directives: buildContentSecurityPolicy(config) },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'same-site' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      hsts: config.isProduction ? { maxAge: 15552000, includeSubDomains: true } : false,
      frameguard: { action: 'deny' }
    })
  );

  // CORS: reflect only explicitly allowed origins (never "*").
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && config.allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  });

  const globalLimiter = createRateLimiter({
    name: 'global',
    windowMs: 15 * 60 * 1000,
    max: options.globalRateLimitMax || 600,
    enabled: config.rateLimit.enabled && !options.disableRateLimit,
    skip: (req) => !req.path.startsWith('/api/'),
    keyGenerator: (req) => `global:${clientIp(req, { trustForwarded: config.rateLimit.trustForwardedFor })}`
  });
  app.use(globalLimiter);

  app.use(express.json({ limit: '256kb' }));

  // Pinned @supabase/supabase-js UMD bundle served from node_modules.
  app.get('/vendor/supabase.js', (req, res) => {
    try {
      const umdPath = require.resolve('@supabase/supabase-js/dist/umd/supabase.js');
      if (!fs.existsSync(umdPath)) return res.status(404).send('Supabase browser bundle not found');
      res.type('application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(umdPath);
    } catch {
      return res.status(404).send('Supabase browser bundle not found');
    }
  });

  const drive = options.drive || driveModule;
  const sheets = options.sheets || sheetsModule;
  const deps = { client, anonClient, createAnonClient: createPublicClient, config, logger, auth, drive, sheets, revealTokens };
  app.use(createPublicRoutes(deps));
  app.use(createAccountRoutes(deps));
  app.use(createOrderRoutes(deps));
  app.use(createAdminRoutes(deps));
  app.use(createAdminCircularRoutes(deps));
  app.use(createCircularCronRoutes(deps));
  // Teletalk watcher: admin-only dashboard API + secret-guarded cron hook.
  app.use(createTeletalkRoutes(deps));
  app.use(createTeletalkCronRoutes(deps));
  // Product catalogue: public reads + admin-managed categories/products.
  app.use(createProductRoutes(deps));
  app.use(createAdminProductRoutes(deps));
  // Offline document converter: uploads go to the self-hosted OCR service.
  app.use(createConverterRoutes({ ...deps, fetchImpl: options.converterFetch }));

  // Unknown API routes always answer with JSON (registered before static GETs).
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'Not found.', code: 'not_found' });
    }
    return next();
  });

  // Static allowlist — never expose server code, .env, or migrations.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const requestPath = req.path === '/' ? '/index.html' : req.path;
    if (!isAllowedPublicPath(requestPath)) return res.status(404).send('Not found');

    const relative = requestPath.slice(1);
    const candidates = [path.join(__dirname, 'public', relative), path.join(process.cwd(), 'public', relative)];
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (!found) return res.status(404).send('Static asset not found');

    return res.sendFile(found);
  });

  app.use(errorHandler({ logger }));

  return app;
}

// ---------------------------------------------------------------------------
// Vercel / Express launcher compatibility
// ---------------------------------------------------------------------------
// Depending on the builder version, Vercel's Express launcher loads *this* file
// and requires the module itself to be a request handler. With a plain
// `{ createApp }` export the whole deployment dies before Express runs:
//
//   Invalid export found in module "/var/task/app.js".
//   The default export must be a function or server.
//   Node.js process exited with exit status: 1   →   500 FUNCTION_INVOCATION_FAILED
//
// So the module is now callable: it builds the application once, lazily, and
// forwards every request to it. `createApp` and the helpers stay available as
// properties, which keeps `server.js` and the tests unchanged.
let lazyApp = null;

function appHandler(req, res, next) {
  if (!lazyApp) {
    try {
      lazyApp = createApp();
    } catch (err) {
      lazyApp = createDegradedApp({ error: err });
    }
  }
  return lazyApp(req, res, next);
}

appHandler.createApp = createApp;
appHandler.PUBLIC_FILES = PUBLIC_FILES;
appHandler.isAllowedPublicPath = isAllowedPublicPath;
appHandler.buildContentSecurityPolicy = buildContentSecurityPolicy;
appHandler.default = appHandler;

module.exports = appHandler;
