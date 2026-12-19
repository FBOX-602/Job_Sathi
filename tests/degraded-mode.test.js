'use strict';

/**
 * Regression guard for the production outage on 2026-12-18: a bad environment
 * variable made `createApp()` throw, `server.js` called `process.exit(1)`, and
 * Vercel answered FUNCTION_INVOCATION_FAILED for *every* route — the homepage
 * included. The site must always serve pages and report the cause as JSON.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createDegradedApp, safeIssues } = require('../lib/degradedApp');

function get(app, path) {
  return new Promise((resolve, reject) => {
    // `app` is either an Express application (has .listen) or a bare Node
    // request handler — exactly what Vercel's launcher may load.
    const server = (app.listen ? app : http.createServer(app)).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const req = http.get({ host: '127.0.0.1', port, path }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          server.close();
          resolve({ status: res.statusCode, headers: res.headers, body });
        });
      });
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
    });
  });
}

const configError = Object.assign(
  new Error('Invalid server configuration:\n - SUPABASE_ANON_KEY is required.'),
  { issues: ['SUPABASE_ANON_KEY is required.'] }
);

test('degraded mode still serves the static homepage', async () => {
  const res = await get(createDegradedApp({ error: configError }), '/');
  assert.equal(res.status, 200);
  assert.match(res.body, /<html/i);
});

test('degraded mode serves the jobs page instead of failing the function', async () => {
  const res = await get(createDegradedApp({ error: configError }), '/jobs.html');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /html/);
});

test('degraded healthz reports the offending variable, never a secret value', async () => {
  const res = await get(createDegradedApp({ error: configError }), '/api/healthz');
  assert.equal(res.status, 503);
  const json = JSON.parse(res.body);
  assert.equal(json.status, 'degraded');
  assert.equal(json.reason, 'configuration_invalid');
  assert.deepEqual(json.problems, ['SUPABASE_ANON_KEY is required.']);
  assert.equal(json.database.readable, false);
  assert.equal(json.database.via, null);
});

test('degraded api routes answer json with a reason instead of throwing', async () => {
  const res = await get(createDegradedApp({ error: configError }), '/api/jobs');
  assert.equal(res.status, 503);
  const json = JSON.parse(res.body);
  assert.equal(json.reason, 'configuration_invalid');
  assert.equal(json.jobs, null);
});

test('safeIssues falls back to the error message when no issue list exists', () => {
  assert.deepEqual(safeIssues(new Error('boom')), ['boom']);
  assert.deepEqual(safeIssues(null), ['Unknown configuration error.']);
});

test('app.js itself is callable — Vercel requires a function default export', async () => {
  const appModule = require('../app');
  assert.equal(typeof appModule, 'function', 'module export must be a request handler');
  assert.equal(typeof appModule.default, 'function');
  assert.equal(typeof appModule.createApp, 'function', 'createApp must stay available');

  const res = await get(appModule, '/');
  assert.equal(res.status, 200);
  assert.match(res.body, /<html/i);
});

test('the lazy handler still answers api routes as JSON', async () => {
  const appModule = require('../app');
  const res = await get(appModule, '/api/healthz');
  assert.ok([200, 503].includes(res.status));
  assert.doesNotThrow(() => JSON.parse(res.body));
});
