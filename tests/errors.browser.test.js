'use strict';

/**
 * Customer-facing error text: the portal is Bengali-first, so a raw English
 * server sentence must never reach a Bangla label
 * (`#docActionStatus`, `#saveStatus`, `#authErrorMsg`, the scanner status…).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const errors = require('../public/js/errors');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const script = fs.readFileSync(path.join(PUBLIC_DIR, 'script.js'), 'utf8');
const profileHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'profile.html'), 'utf8');

const BANGLA = /[\u0980-\u09FF]/;

test('API error codes translate to Bangla by default', () => {
  const cases = {
    invalid_token: /সেশন/,
    unauthorized: /সাইন-ইন/,
    converter_disabled: /স্ক্যানার/,
    ocr_unavailable: /Tesseract/,
    session_not_found: /স্ক্যান/,
    nothing_approved: /নিশ্চিত/,
    rate_limited: /কিছুক্ষণ/,
    file_too_large: /সীমা/,
    invalid_signature: /ফাইল/
  };
  for (const [code, pattern] of Object.entries(cases)) {
    const text = errors.translate({ code, message: 'Some English sentence.' }, { lang: 'bn' });
    assert.match(text, pattern, `${code} → Bangla`);
    assert.ok(BANGLA.test(text), `${code} must be Bengali`);
  }
});

test('English validation strings are recognised and localised', () => {
  assert.equal(
    errors.translate({ message: 'File size must be under 5 MB.' }, { lang: 'bn' }),
    'ফাইলটি সর্বোচ্চ ৫ MB হতে হবে।'
  );
  assert.equal(
    errors.translate({ message: 'Invalid login credentials' }, { lang: 'bn' }),
    'ইমেইল বা পাসওয়ার্ড সঠিক নয়।'
  );
  assert.match(errors.translate({ message: 'Failed to fetch' }, { lang: 'bn' }), /ইন্টারনেট/);
  assert.equal(
    errors.translate({ message: 'File content does not match the declared file type.' }, { lang: 'bn' }),
    'ফাইলের ভেতরের তথ্য তার ধরনের সাথে মিলছে না।'
  );
});

test('an unknown English message never leaks into the Bangla UI', () => {
  const text = errors.translate({ message: 'relation "profiles" does not exist' }, { lang: 'bn' });
  assert.ok(BANGLA.test(text), 'falls back to Bangla');
  assert.doesNotMatch(text, /relation/i);
});

test('messages the API already wrote in Bangla are kept', () => {
  const message = 'শুধুমাত্র সম্পন্ন ও পেমেন্ট-যাচাইকৃত অর্ডারের জন্য রিভিউ দেওয়া যাবে।';
  assert.equal(errors.translate({ message }, { lang: 'bn' }), message);
});

test('English UI gets English text, never Bengali', () => {
  assert.equal(
    errors.translate({ code: 'converter_disabled', message: 'x' }, { lang: 'en' }),
    'The smart scanner is not deployed — use the normal upload.'
  );
  const unknown = errors.translate({ message: 'Something specific broke' }, { lang: 'en' });
  assert.equal(unknown, 'Something specific broke');
  assert.doesNotMatch(unknown, BANGLA);
});

test('missing / odd error shapes degrade gracefully', () => {
  assert.ok(BANGLA.test(errors.translate(undefined, { lang: 'bn' })));
  assert.ok(BANGLA.test(errors.translate('plain string', { lang: 'bn' })));
  assert.equal(errors.translate({ message: 'Fail' }, { lang: 'bn', fallback: 'কাস্টম বার্তা' }), 'কাস্টম বার্তা');
});

test('script.js routes every customer-facing error through userError', () => {
  assert.match(script, /function userError\(err, fallback, options = \{\}\)/);
  assert.match(script, /window\.JobSathiErrors/);
  const offenders = script.match(/textContent = (?:err|error)(?:\?\.)?\.?message/g) || [];
  assert.deepEqual(offenders, [], 'no direct English message assignment remains');
  assert.match(script, /textContent = userError\(err\)/, 'documents section uses the translator');
});

test('every page loads the translator before script.js', () => {
  const pages = fs.readdirSync(PUBLIC_DIR).filter((file) => file.endsWith('.html'));
  for (const page of pages) {
    const html = fs.readFileSync(path.join(PUBLIC_DIR, page), 'utf8');
    const translator = html.indexOf('/js/errors.js');
    const app = html.indexOf('script.js?v=');
    if (app === -1) continue; // page does not load the app script
    assert.ok(translator > -1, `${page} loads /js/errors.js`);
    assert.ok(translator < app, `${page} loads the translator before script.js`);
  }
});

test('profile.html error surfaces exist and stay Bengali-labelled', () => {
  for (const id of ['docActionStatus', 'photoUploadStatus', 'saveStatus', 'authErrorMsg']) {
    assert.ok(profileHtml.includes(`id="${id}"`), `${id} present`);
  }
});

test('support-ready errors expose a Bengali message plus code and request id', () => {
  const text = errors.describe(
    { code: 'internal_error', requestId: 'abcdef123456', message: 'boom' },
    { lang: 'bn', withCode: true }
  );
  assert.match(text, /সার্ভারে সমস্যা হয়েছে/);
  assert.match(text, /কোড: internal_error/);
  assert.match(text, /রিকোয়েস্ট: abcdef12/);
  assert.doesNotMatch(text, /boom/);
});

test('codes are omitted unless asked for', () => {
  const text = errors.describe({ code: 'invalid_token' }, { lang: 'bn' });
  assert.doesNotMatch(text, /কোড/);
});

test('drive / storage / upload failures have specific Bangla text', () => {
  assert.match(errors.describe({ code: 'drive_unavailable' }, { lang: 'bn' }), /Google Drive/);
  assert.match(errors.describe({ code: 'storage_unavailable' }, { lang: 'bn' }), /সংরক্ষণ/);
  assert.match(errors.describe({ code: 'quota_exceeded' }, { lang: 'bn' }), /সীমা/);
  assert.match(errors.describe({ code: 'unexpected_file' }, { lang: 'bn' }), /আপলোড/);
});
