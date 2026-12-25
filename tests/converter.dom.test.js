'use strict';

/**
 * Document scanner UI wiring in public/profile.html + public/script.js.
 *
 * These are source-level assertions (the module talks to /api/converter/* and a
 * headless browser is not available here), so we pin the contract: the block
 * exists, it starts hidden, the confirm step is explicit, and every network
 * call hits the documented endpoints.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(PUBLIC_DIR, 'profile.html'), 'utf8');
const script = fs.readFileSync(path.join(PUBLIC_DIR, 'script.js'), 'utf8');
const css = fs.readFileSync(path.join(PUBLIC_DIR, 'style.css'), 'utf8');

test('scanner block lives inside the documents section and starts hidden', () => {
  const start = html.indexOf('id="documentsSection"');
  const scanner = html.indexOf('id="docScanner"');
  assert.ok(start > -1, 'documents section exists');
  assert.ok(scanner > start, 'scanner is rendered inside the documents section');
  assert.match(html.slice(scanner - 80, scanner + 80), /hidden/, 'hidden until the service is configured');
});

test('every control the module binds to exists exactly once', () => {
  for (const id of [
    'dcDrop',
    'dcInput',
    'dcFiles',
    'dcProcess',
    'dcClear',
    'dcStatus',
    'dcReview',
    'dcGroups',
    'dcWarnings',
    'dcRaw',
    'dcConfirm',
    'dcCancel',
    'dcConfirmStatus'
  ]) {
    assert.equal(html.split(`id="${id}"`).length - 1, 1, `${id} appears exactly once`);
  }
});

test('file input accepts only PDF/JPG/PNG and is multi-select', () => {
  const input = html.match(/<input[^>]*id="dcInput"[^>]*>/)[0];
  assert.match(input, /accept="application\/pdf,image\/jpeg,image\/png"/);
  assert.match(input, /multiple/);
  assert.match(input, /type="file"/);
});

test('the module calls the documented converter endpoints with auth', () => {
  assert.match(script, /apiFetch\("\/api\/converter\/extract"/);
  assert.match(script, /`\/api\/converter\/sessions\/\$\{dcState\.sessionId\}\/preview`/);
  assert.match(script, /`\/api\/converter\/sessions\/\$\{dcState\.sessionId\}\/confirm`/);
  const apiFetch = script.slice(script.indexOf('async function apiFetch'));
  assert.match(apiFetch.slice(0, 400), /Authorization/, 'apiFetch attaches the session token');
});

test('nothing is saved before the customer clicks confirm', () => {
  const processFn = script.slice(script.indexOf('async function dcProcess'), script.indexOf('function dcRenderReview'));
  assert.doesNotMatch(processFn, /confirm/, 'scanning alone never confirms');
  assert.match(script, /#dcConfirm[\s\S]{0,200}dcConfirm/);
  const confirmFn = script.slice(script.indexOf('async function dcConfirm'), script.indexOf('function dcReset'));
  assert.ok(
    confirmFn.indexOf('/preview') < confirmFn.indexOf('/confirm'),
    'edits are stored as a preview before the confirm call'
  );
});

test('the scanner hides itself when no converter service is deployed', () => {
  assert.match(script, /api\/public-config/);
  assert.match(script, /if \(!cfg\?\.converterEnabled\) return;/);
  assert.match(script, /scanner\.hidden = false;/, 'revealed only after the config says so');
});

test('review UI exposes per-field status and conflict choices', () => {
  assert.match(script, /dcStatusLabel/);
  assert.match(script, /statusFound/);
  assert.match(script, /statusConflict/);
  assert.match(script, /data-dc-pick/);
  assert.match(script, /data-dc-field/);
});

test('scanner styles are themed with the site palette', () => {
  assert.match(css, /\.doc-scanner\s*\{/);
  assert.match(css, /\.dc-drop\s*\{/);
  assert.match(css, /\.dc-conflict-option\s*\{/);
  assert.match(css, /@media \(max-width: 620px\)/);
});

test('every page points at the same script/style build', () => {
  // One cache-bust value for the whole site: a half-bumped deploy leaves
  // customers on a stale script.js next to a fresh style.css.
  const versions = new Set();
  for (const page of fs.readdirSync(PUBLIC_DIR).filter((file) => file.endsWith('.html'))) {
    const text = fs.readFileSync(path.join(PUBLIC_DIR, page), 'utf8');
    for (const match of text.matchAll(/(?:script\.js|style\.css)\?v=([0-9a-z]+)/g)) versions.add(match[1]);
  }
  assert.deepEqual([...versions], ['20261227c']);
  assert.match(html, /script\.js\?v=20261227c/);
  // The scanner module is bumped with the build so the diagnostics line in the
  // UI identifies which file the browser actually loaded.
  assert.match(fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'ocrScanner.js'), 'utf8'), /VERSION = '20261227c'/);
});
