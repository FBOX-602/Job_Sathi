'use strict';

/**
 * Turns the live Teletalk listing into a ready-to-run SQL file.
 *
 * Why this exists: the browser button needs the API + service role to be
 * healthy end to end. When that path is unavailable (or someone simply prefers
 * the database console) this exports the *exact same rows* the importer would
 * insert, so pasting it into the Supabase SQL editor produces identical cards.
 *
 * The statement is deliberately idempotent:
 *   insert ... on conflict do nothing
 * hits both unique indexes on job_circulars — (source, external_id) for the
 * Teletalk identity and job_code for the GJOB code — so running it twice, or
 * running it after a partial import, can never duplicate a card or overwrite a
 * price the admin already edited.
 */

const { mapTeletalkJobToCircular, DEFAULT_FEE, IMPORT_SOURCE } = require('./teletalkImport');

const COLUMNS = [
  'org',
  'org_en',
  'short_name',
  'short_en',
  'title',
  'title_en',
  'ministry',
  'ministry_en',
  'category',
  'vacancies',
  'vacancies_en',
  'grade',
  'grade_en',
  'salary',
  'salary_en',
  'start_date',
  'start_en',
  'end_date',
  'end_en',
  'deadline',
  'deadline_en',
  'status',
  'fee',
  'description',
  'description_en',
  'requirements',
  'requirements_en',
  'duties',
  'duties_en',
  'official_url',
  'is_active',
  'job_code',
  'source',
  'external_id',
  'source_url',
  'source_label'
];

function quote(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value) || (typeof value === 'object' && value !== null)) {
    return `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** @returns {string} a single idempotent insert statement (may be empty). */
function buildImportSql(rows, { fee = DEFAULT_FEE, batchLabel = '' } = {}) {
  const values = rows
    .filter(Boolean)
    .map((row) => `  (${COLUMNS.map((column) => quote(row[column])).join(', ')})`);

  if (!values.length) {
    return `-- কিছুই নেই: Teletalk তালিকা খালি এসেছে${batchLabel ? ` (${batchLabel})` : ''}।\n`;
  }

  return [
    '-- ===================================================================',
    `-- Teletalk সরকারি পদ → job_circulars (${values.length}টি কার্ড, ফি ৳${fee})`,
    `-- তৈরি: ${new Date().toISOString()}`,
    '--',
    '-- চালানোর নিয়ম: Supabase → SQL Editor → পুরোটা পেস্ট → Run',
    '--   * `on conflict do nothing` → দুইবার চালালেও ডুপ্লিকেট হবে না',
    '--   * আপনার নিজের (manual) কার্ড বা বদলানো দাম কিছুই বদলাবে না',
    '--   * source = \'teletalk\' → প্যানেলে চেনা যাবে',
    '-- ===================================================================',
    '',
    `insert into public.job_circulars (${COLUMNS.join(', ')})`,
    'values',
    values.join(',\n'),
    'on conflict do nothing;',
    '',
    '-- যাচাই:',
    `select count(*) as imported from public.job_circulars where source = '${IMPORT_SOURCE}';`,
    ''
  ].join('\n');
}

function buildImportSqlFromJobs(jobs, options = {}) {
  const rows = (jobs || [])
    .map((job) => mapTeletalkJobToCircular(job, { fee: options.fee || DEFAULT_FEE, now: options.now || new Date() }))
    .filter(Boolean);
  return { sql: buildImportSql(rows, options), rows: rows.length };
}

module.exports = { buildImportSql, buildImportSqlFromJobs, COLUMNS, quote };
