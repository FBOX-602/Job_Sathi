'use strict';

/**
 * Application error types + Express error handling.
 *
 * Rules:
 *  - Operational errors (bad input, auth, quota) carry a safe message for clients.
 *  - Unexpected errors are logged with full detail and reported to clients as a
 *    generic message plus a request id — never a raw database/driver message.
 */

class AppError extends Error {
  constructor(message, status = 400, code = 'app_error', details = undefined) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.expose = true;
    // Operator-facing 5xx hints (e.g. "run the migration first") opt in with
    // `alwaysExpose`; everything else keeps the generic 5xx message.
    this.alwaysExpose = false;
    this.details = details;
  }
}

class ConfigError extends Error {
  constructor(message, issues = []) {
    super(message);
    this.name = 'ConfigError';
    this.issues = issues;
    this.expose = false;
  }
}

const badRequest = (message, code = 'bad_request') => new AppError(message, 400, code);
const unauthorized = (message = 'Authentication required.', code = 'unauthorized') =>
  new AppError(message, 401, code);
const forbidden = (message = 'You do not have access to this resource.', code = 'forbidden') =>
  new AppError(message, 403, code);
const notFound = (message = 'Not found.', code = 'not_found') => new AppError(message, 404, code);
const conflict = (message, code = 'conflict') => new AppError(message, 409, code);
const tooMany = (message, code = 'rate_limited') => new AppError(message, 429, code);
const unavailable = (message, code = 'unavailable') => new AppError(message, 503, code);

/** Wrap an async handler so rejections reach the error middleware (Express 4 safety net). */
function asyncHandler(fn) {
  return function wrapped(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function requestContext(logger) {
  return function attachContext(req, res, next) {
    req.id = typeof req.id === 'string' && req.id ? req.id : require('crypto').randomUUID();
    res.setHeader('X-Request-Id', req.id);
    req.log = logger.child ? logger.child({ requestId: req.id }) : logger;
    next();
  };
}

function errorHandler({ logger = console } = {}) {
  // Express identifies error middleware by arity (4 args), so `next` must stay.
  return function handleError(err, req, res, next) {
    if (res.headersSent) return next(err);

    const requestId = req.id || 'unknown';

    // Multer file size limit
    if (err && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'Uploaded file exceeds the allowed size limit.', code: 'file_too_large', requestId });
    }
    if (err && err.code === 'LIMIT_UNEXPECTED_FILE') {
      return res.status(400).json({ error: 'Unexpected file field in upload.', code: 'unexpected_file', requestId });
    }
    // Body parser errors
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body is too large.', code: 'payload_too_large', requestId });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Request body is not valid JSON.', code: 'invalid_json', requestId });
    }

    const status = Number(err?.status) || 500;
    const expose = (Boolean(err?.expose) && status < 500) || err?.alwaysExpose === true;

    if (status >= 500) {
      logger.error?.('Unhandled request error', {
        requestId,
        method: req.method,
        path: req.originalUrl,
        errorName: err?.name,
        errorMessage: err?.message,
        stack: err?.stack
      });
    } else {
      logger.warn?.('Request rejected', {
        requestId,
        method: req.method,
        path: req.originalUrl,
        status,
        code: err?.code,
        errorMessage: err?.message
      });
    }

    res.status(status).json({
      error: expose ? err.message : 'Something went wrong. Please try again later.',
      ...(expose && err.code ? { code: err.code } : status >= 500 ? { code: 'internal_error' } : {}),
      // A short, non-sensitive fingerprint for on-screen diagnostics. Callers
      // opt in by setting `error.diagnostic`; 4xx never reports one.
      ...(status >= 500 && err?.diagnostic
        ? { diagnostic: String(err.diagnostic).replace(/[\r\n]+/g, ' ').slice(0, 160) }
        : {}),
      requestId
    });
  };
}

function notFoundHandler() {
  return function handleNotFound(req, res) {
    res.status(404).json({ error: 'Not found.', code: 'not_found' });
  };
}

module.exports = {
  AppError,
  ConfigError,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  tooMany,
  unavailable,
  asyncHandler,
  requestContext,
  errorHandler,
  notFoundHandler
};
