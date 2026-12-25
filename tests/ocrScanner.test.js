'use strict';

/**
 * Browser OCR wiring — `public/js/ocrScanner.js`.
 *
 * A headless browser with a real WASM engine is not available here, so the
 * contract is pinned instead:
 *   - the engine, its core and the language data are served from /js/ocr/
 *     (never a CDN, so no third party ever sees a customer's photo)
 *   - extracted values only land in fields that are still empty
 *   - dates / selects / checkboxes follow the real form's rules
 *   - app.js actually serves the .wasm.js and .traineddata.gz assets
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { createApp } = require('../app');
const { loadConfig } = require('../lib/config');
const { createFakeSupabase } = require('./helpers/fakeSupabase');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const OCR_DIR = path.join(PUBLIC_DIR, 'js', 'ocr');
const SOURCE = fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'ocrScanner.js'), 'utf8');
const OCR = require('../public/js/ocrScanner');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger;
  }
};

// ------------------------------------------------------------------ assets
test('the OCR engine, cores and language data ship with the app', () => {
  const expected = {
    'tesseract.min.js': 40_000,
    'worker.min.js': 80_000,
    'tesseract-core-simd-lstm.wasm.js': 2_000_000,
    'tesseract-core-lstm.wasm.js': 2_000_000,
    'ben.traineddata.gz': 1_000_000,
    'eng.traineddata.gz': 2_000_000
  };
  for (const [file, minBytes] of Object.entries(expected)) {
    const full = path.join(OCR_DIR, file);
    assert.ok(fs.existsSync(full), `${file} must be vendored`);
    assert.ok(fs.statSync(full).size >= minBytes, `${file} looks truncated`);
  }
});

test('nothing is loaded from a third-party host', () => {
  const urls = SOURCE.match(/https?:\/\/[^\s'"`)]+/g) || [];
  assert.deepEqual(urls, [], 'the scanner must not call out to the internet');
  assert.match(SOURCE, /localStorage|authSession/);
});

test('app.js serves the OCR assets and allows the WASM engine', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  assert.match(appSource, /OCR_ASSET_EXTENSIONS = \/\\\.\(js\|wasm\|gz\)\$\/i/);
  assert.match(appSource, /'wasm-unsafe-eval'/);
  assert.match(appSource, /workerSrc: \["'self'", 'blob:'\]/);
});

test('the engine URLs point at the local folder', () => {
  assert.equal(OCR.corePathFor('/js/ocr/', true), '/js/ocr/tesseract-core-simd-lstm.wasm.js');
  assert.equal(OCR.corePathFor('/js/ocr/', false), '/js/ocr/tesseract-core-lstm.wasm.js');
  const options = OCR.workerOptions('/js/ocr/', true, () => {});
  assert.equal(options.workerPath, '/js/ocr/worker.min.js');
  assert.equal(options.gzip, true);
});

test('the language path is an absolute URL with no trailing slash', () => {
  // tesseract.js only downloads traineddata for an http(s) langPath; a
  // relative one silently reads the IndexedDB cache and fails the scan.
  const options = OCR.workerOptions('/js/ocr/', true, () => {}, 'https://job-sathi.test');
  assert.equal(options.langPath, 'https://job-sathi.test/js/ocr');
  assert.equal(options.workerPath, 'https://job-sathi.test/js/ocr/worker.min.js');
  assert.equal(options.corePath, 'https://job-sathi.test/js/ocr/tesseract-core-simd-lstm.wasm.js');
  assert.match(options.langPath, /^https?:\/\/[^/]+\/js\/ocr$/);
  assert.ok(!options.langPath.endsWith('/'), 'tesseract.js appends the slash itself');
});

test('a blocked blob worker has a same-origin fallback', () => {
  const fallback = OCR.workerOptions('/js/ocr/', true, null, 'https://job-sathi.test', { workerBlobURL: false });
  assert.equal(fallback.workerBlobURL, false);
  assert.equal(fallback.workerPath, 'https://job-sathi.test/js/ocr/worker.min.js');
  const plain = OCR.workerOptions('/js/ocr/', true, null, 'https://job-sathi.test');
  assert.equal(plain.workerBlobURL, undefined, 'tesseract.js default (blob) is used first');
});

test('preflight names the exact missing asset', () => {
  const failures = OCR.summarizeFailures([
    { id: 'worker', ok: true, detail: '200' },
    { id: 'core', ok: false, detail: '404' },
    { id: 'server', ok: false, detail: 'ben.traineddata.gz' }
  ]);
  assert.match(failures, /WASM/);
  assert.match(failures, /core 404/);
  assert.match(failures, /servert|সার্ভারে OCR ইঞ্জিন ফাইল নেই/);
  assert.equal(OCR.summarizeFailures([{ id: 'worker', ok: true }]), '');
  assert.match(OCR.VERSION, /^\d{8}[a-z]$/, 'a support screenshot must show the build');
});

test('engine failures are explained in Bangla, never as raw English', () => {
  assert.match(OCR.errorText(undefined, '', 'Error: Not found in cache'), /ভাষার ডেটা/);
  assert.match(OCR.errorText(undefined, '', 'Network error while fetching https://x/ben.traineddata.gz'), /ইন্টারনেট/);
  assert.match(OCR.errorText(undefined, '', 'Failed to load TesseractCore'), /ব্রাউজার/);
  const generic = OCR.errorText(undefined, '', 'boom');
  assert.doesNotMatch(generic, /boom/);
  assert.match(generic, /সমস্যা/);
});

// ------------------------------------------------------------------ helpers
test('progress and status text stay in Bangla', () => {
  assert.equal(OCR.progressText({ status: 'recognizing text', progress: 0.5 }), 'টেক্সট পড়া হচ্ছে — 50%');
  assert.equal(OCR.progressText({ status: 'recognizing text', progress: 0.25 }, 2, 3), 'টেক্সট পড়া হচ্ছে (2/3) — 25%');
  assert.equal(OCR.statusBadge('found').text, 'পাওয়া গেছে');
  assert.equal(OCR.statusBadge('conflict').text, 'দুই ডকুমেন্টে আলাদা');
  assert.equal(OCR.statusBadge('review').key, 'review');
});

test('only ISO dates reach a date input', () => {
  assert.equal(OCR.dateValue('2002-08-15'), '2002-08-15');
  assert.equal(OCR.dateValue('১৫/০৮/২০০২'), '');
  assert.equal(OCR.dateValue(''), '');
});

test('files are rejected before any decoding work', () => {
  assert.equal(OCR.acceptFile({ size: 10, type: 'image/jpeg' }), '');
  assert.equal(OCR.acceptFile({ size: OCR.MAX_BYTES + 1, type: 'image/jpeg' }), 'file_too_large');
  assert.equal(OCR.acceptFile({ size: 10, type: 'application/pdf' }), '', 'a PDF is accepted');
  assert.equal(OCR.acceptFile({ size: 10, type: 'application/x-msdownload' }), 'unsupported_type');
  assert.equal(OCR.acceptFile(null), 'invalid_signature');
});

// -------------------------------------------------------------------- form
function buildForm() {
  const dom = new JSDOM(`<!doctype html><html><body>
    <form id="profileForm">
      <input name="name" type="text">
      <input name="fatherName" type="text" value="পুরনো নাম">
      <input name="dob" type="date">
      <select name="gender"><option value="">নির্বাচন করুন</option><option value="Male">Male / পুরুষ</option><option value="Female">Female / নারী</option></select>
      <select name="sscExam"><option value="">Select</option><option>S.S.C</option></select>
      <input name="nid" type="text" disabled>
      <input name="consent" type="checkbox">
      <textarea name="extraNotes"></textarea>
    </form>
  </body></html>`, { runScripts: 'outside-only' });
  const window = dom.window;
  window.eval(SOURCE);
  return { dom, window, form: window.document.getElementById('profileForm'), api: window.JobSathiOcr };
}

test('extracted fields fill empty inputs only', () => {
  const { window, form, api } = buildForm();
  const result = api.fillForm(form, {
    name: { value: 'মোঃ রহিম উদ্দিন' },
    fatherName: { value: 'মোঃ করিম উদ্দিন' },
    dob: { value: '2002-08-15' },
    gender: { value: 'Male' },
    extraNotes: { value: 'অভিজ্ঞতা ৫ বছর' }
  });

  assert.equal(form.elements.name.value, 'মোঃ রহিম উদ্দিন');
  assert.equal(form.elements.dob.value, '2002-08-15');
  assert.equal(form.elements.gender.value, 'Male');
  assert.equal(form.elements.extraNotes.value, 'অভিজ্ঞতা ৫ বছর');
  // The customer's own answer wins; it is reported, not overwritten.
  assert.equal(form.elements.fatherName.value, 'পুরনো নাম');
  assert.ok(result.kept.includes('fatherName'));
  assert.ok(result.filled.includes('name'));
  assert.ok(window.document.querySelector('[name="name"]').classList.contains('ocr-filled'));
  window.close();
});

test('blanks, unknown keys and unusable controls are skipped', () => {
  const { window, form, api } = buildForm();
  const result = api.fillForm(form, {
    name: { value: '   ' },
    nid: { value: '1998234567' },
    consent: { value: 'yes' },
    sscExam: { value: 'Dakhil' },
    notAField: { value: 'x' }
  });

  assert.equal(form.elements.name.value, '');
  assert.equal(form.elements.nid.value, '');
  assert.equal(form.elements.sscExam.value, '');
  assert.equal(result.filled.length, 0);
  assert.ok(result.unknown.includes('notAField'));
  assert.ok(result.unknown.includes('sscExam'));
  window.close();
});

test('the panel exists in profile.html and starts hidden', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'profile.html'), 'utf8');
  assert.match(html, /id="ocrScanCard"[^>]*hidden/);
  assert.match(html, /id="ocrScanInput"[^>]*accept="image\/jpeg,image\/png,image\/webp,application\/pdf"[^>]*multiple/);
  assert.match(html, /<script src="\/js\/ocrScanner\.js\?v=\d{8}[a-z]"><\/script>/);
  assert.match(html, /কোথাও\s*\n?\s*আপলোড বা সংরক্ষণ হয় না/);
});

test('the scanner sits inside the document vault, not on the profile form', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'profile.html'), 'utf8');
  const vaultStart = html.indexOf('id="documentsSection"');
  const card = html.indexOf('id="ocrScanCard"');
  const vaultEnd = html.indexOf('id="saved-jobs"');
  assert.ok(vaultStart > -1 && card > -1 && vaultEnd > vaultStart, 'anchors present');
  assert.ok(vaultStart < card && card < vaultEnd, 'scan card lives in the documents tab');
  // The profile form must stay out of the vault panel: it is where the fields land.
  const form = html.indexOf('id="profileForm"');
  assert.ok(form > -1 && form < vaultStart, 'profile form stays in the profile section');
});

test('the scanner accepts as many documents as the server does', () => {
  const routes = fs.readFileSync(path.join(__dirname, '..', 'routes', 'converterRoutes.js'), 'utf8');
  const serverMax = Number((routes.match(/const MAX_FILES = (\d+);/) || [])[1]);
  assert.equal(OCR.MAX_FILES, serverMax, 'client and server caps must agree');
  assert.equal(OCR.MAX_FILES, 10);
  // The copy in the card must not promise a different number than the code.
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'profile.html'), 'utf8');
  assert.match(html, /একসাথে ১০টি পর্যন্ত/);
});

test('applying the review jumps to the profile tab instead of dead-ending', () => {
  // The scanner lives in the vault tab, the fields in the profile tab: without
  // the switch the customer sees nothing happen.
  assert.match(SOURCE, /switchDashboardTab\('my_profile'\)/);
  assert.match(SOURCE, /filled\.length\s*\)\s*\{\s*form\.dispatchEvent/);
});

// ------------------------------------------------------------------ served
test('/api/ocr/status answers before any scan', async () => {
  const client = createFakeSupabase({ tables: {}, users: {} });
  const config = loadConfig({
    NODE_ENV: 'test',
    SUPABASE_URL: 'https://test-project.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    RATE_LIMIT_ENABLED: 'false'
  });
  const app = createApp({ config, client, anonClient: client, logger: silentLogger });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/ocr/status`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.ready, true);
    assert.deepEqual(body.missing, []);
    assert.deepEqual(body.languages, ['ben', 'eng']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the static handler really serves the OCR files', async () => {
  const client = createFakeSupabase({ tables: {}, users: {} });
  const config = loadConfig({
    NODE_ENV: 'test',
    SUPABASE_URL: 'https://test-project.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    RATE_LIMIT_ENABLED: 'false'
  });
  const app = createApp({ config, client, anonClient: client, logger: silentLogger });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const worker = await fetch(`${base}/js/ocr/worker.min.js`);
    assert.equal(worker.status, 200);
    assert.ok((await worker.text()).length > 80_000);

    const data = await fetch(`${base}/js/ocr/ben.traineddata.gz`);
    assert.equal(data.status, 200);

    const blocked = await fetch(`${base}/js/ocr/../script.js`);
    assert.notEqual(blocked.status, 200, 'traversal stays blocked');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
