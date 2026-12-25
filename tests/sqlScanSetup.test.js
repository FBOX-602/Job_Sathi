'use strict';

/**
 * `docs/sql/document_scan_setup.sql` is the one file the operator pastes into
 * Supabase. It must cover every column this code writes, or a scan silently
 * ends up in memory (that is exactly what `PGRST204` meant on the live site).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SQL = fs.readFileSync(path.join(__dirname, '..', 'docs', 'sql', 'document_scan_setup.sql'), 'utf8');

const SESSION_COLUMNS = [
  'user_id',
  'status',
  'draft',
  'approved',
  'applied_fields',
  'document_count',
  'parser_version',
  'confirmed_at',
  'created_at',
  'updated_at',
  'source',
  'slot_keys',
  'applied_keys',
  'client_document_ids'
];

const EXTRACTION_COLUMNS = [
  'session_id',
  'user_id',
  'file_name',
  'mime_type',
  'file_size',
  'checksum',
  'doc_type',
  'engine',
  'status',
  'extracted_text',
  'extracted_data',
  'created_at',
  'slot_key',
  'client_document_id',
  'character_count',
  'confidence',
  'source'
];

function hasColumn(column) {
  const declared = new RegExp(`^\\s*${column}\\s`, 'm');
  const added = new RegExp(`add column if not exists\\s+${column}\\b`, 'i');
  return declared.test(SQL) || added.test(SQL);
}

test('every session column the store writes exists in the setup SQL', () => {
  const missing = SESSION_COLUMNS.filter((column) => !hasColumn(column));
  assert.deepEqual(missing, []);
});

test('every extraction column the store writes exists in the setup SQL', () => {
  const missing = EXTRACTION_COLUMNS.filter((column) => !hasColumn(column));
  assert.deepEqual(missing, []);
});

test('the setup script is still one safe, atomic paste', () => {
  assert.match(SQL, /^begin;/m);
  assert.match(SQL, /^commit;/m);
  assert.equal((SQL.match(/^begin;/gm) || []).length, 1);
  assert.equal((SQL.match(/^commit;/gm) || []).length, 1);
  assert.doesNotMatch(SQL, /^\s*drop\s+(table|database|schema)\s/im);
  // Re-running it must be harmless: only create/add/index/policy style changes.
  assert.match(SQL, /create table if not exists/i);
  assert.match(SQL, /add column if not exists/i);
});
