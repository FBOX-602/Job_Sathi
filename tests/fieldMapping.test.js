'use strict';

/**
 * The gap the customer reported: fields the parser knows about, that the form
 * (and therefore the database) never receives.
 *
 * This test walks the catalogue in both directions:
 *   FIELD_GROUPS key  →  <form> input name in public/profile.html
 *   FIELD_GROUPS key  →  profile_upload_data column (via COLUMNS)
 * A field with no input is silently dropped by `fillForm`, so the two lists
 * must agree — that is exactly what was broken.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { FIELD_GROUPS } = require('../lib/converter');
const { COLUMNS } = require('../lib/profileUploadData');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'profile.html'), 'utf8');
const KEYS = FIELD_GROUPS.flatMap((group) => group.fields);

// Names used by <input name="…"> / <select name="…"> / <textarea name="…">.
const INPUT_NAMES = new Set(
  Array.from(HTML.matchAll(/<(?:input|select|textarea)\b[^>]*\bname="([^"]+)"/g)).map((match) => match[1])
);

// Keys that are switches/side channels, not text the scan fills.
const NOT_A_TEXT_FIELD = new Set(['consent', 'experiences', 'sameAsPresent']);

// These feed one `profile_work_experiences` row, not a profile column.
const EXPERIENCE_KEYS = new Set([
  'expOrganization', 'expDesignation', 'expEmployedOn', 'expAddress', 'expFrom', 'expTo'
]);

// Column-map aliases that are written by the form/other fields on purpose.
const ALIASES = new Set([
  'professionalSkills', 'otherSkill', 'otherSkills', 'extraNotes', 'additionalQualifications',
  'mastersApplicable', 'expApplicable', 'sameAsPresent', 'confirmPhone', 'consent'
]);

test('every scanned field has a real input in profile.html', () => {
  const missing = KEYS.filter((key) => !NOT_A_TEXT_FIELD.has(key) && !INPUT_NAMES.has(key));
  assert.deepEqual(missing, [], `no <input name="…"> for: ${missing.join(', ')}`);
});

test('every scanned field maps to a profile_upload_data column', () => {
  const missing = KEYS.filter((key) => !EXPERIENCE_KEYS.has(key) && !COLUMNS[key]);
  assert.deepEqual(missing, [], `no database column for: ${missing.join(', ')}`);
});

test('every database column the form writes comes from a known field', () => {
  const known = new Set(KEYS);
  const orphans = Object.keys(COLUMNS).filter(
    (key) => !known.has(key) && !ALIASES.has(key) && !INPUT_NAMES.has(key)
  );
  assert.deepEqual(orphans, [], `column map has unknown keys: ${orphans.join(', ')}`);
});

test('the scanner review covers every field group', () => {
  const { buildReviewView } = require('../lib/converter');
  const draft = { fields: {}, experiences: [], parserVersion: 'test' };
  const review = buildReviewView(draft, null);
  const reviewKeys = review.flatMap((group) => group.fields.map((field) => field.key));
  assert.deepEqual(reviewKeys.sort(), KEYS.slice().sort());
});
