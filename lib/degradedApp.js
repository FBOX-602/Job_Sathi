'use strict';

/**
 * Fallback HTTP app used when the full server cannot be configured.
 *
 * Why this exists: on Vercel the whole Express app runs inside a single
 * serverless function. If boot-time configuration validation throws and we let
 * it escape (or call `process.exit`), every route — including `/` and the static
 * pages — answers `FUNCTION_INVOCATION_FAILED`, i.e. a blank 500 page with no
 * clue about the cause. A single missing/invalid environment variable must not
 * be able to take the public site down.
 *
 * The degraded app therefore:
 *   - keeps serving the static site from `public/`,
 *   - answers every `/api/*` call with a 503 JSON body that names the offending
 *     environment variables (names only — never values),
 *   - answers `/api/healthz` with a shape compatible with the healthy one.
 */

const path = require('path');
const express = require('express');

/** Config errors carry an `issues` list of variable names; never expose values. */
function safeIssues(error) {
  if (!error) return ['Unknown configuration error.'];
  const issues = Array.isArray(error.issues) ? error.issues.filter(Boolean).map(String) : [];
  if (issues.length > 0) return issues;
  const message = String(error.message || 'Unknown configuration error.');
  return [message];
}

function createDegradedApp({ error, publicDir } = {}) {
  const issues = safeIssues(error);
  const app = express();
  app.disable('x-powered-by');

  const root = publicDir || path.join(__dirname, '..', 'public');

  // Keep the public site usable: pages, styles, scripts and images.
  app.use(
    express.static(root, {
      extensions: ['html'],
      setHeaders: (res) => res.setHeader('Cache-Control', 'no-store')
    })
  );

  const diagnostic = {
    status: 'degraded',
    reason: 'configuration_invalid',
    problems: issues,
    hint:
      'The site is being served without a database connection because the server configuration is invalid. ' +
      'Fix the environment variable(s) listed in "problems" in the Vercel project settings, then redeploy.'
  };

  app.get('/api/healthz', (req, res) =>
    res.status(503).json({
      ...diagnostic,
      database: { readable: false, via: null, probe: null, error: issues[0] || null }
    })
  );

  app.use('/api', (req, res) =>
    res.status(503).json({ ...diagnostic, jobs: null, error: issues[0] || null, path: req.originalUrl })
  );

  return app;
}

module.exports = { createDegradedApp, safeIssues };
