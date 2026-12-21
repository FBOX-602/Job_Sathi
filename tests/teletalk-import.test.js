'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { mapTeletalkJobToCircular, formatBnDate, formatEnDate } = require('../lib/teletalkImport');
const { importTeletalkJobs, countPublicCards } = require('../lib/teletalkImportRunner');
const { buildImportSqlFromJobs } = require('../lib/teletalkSqlExport');
const { normaliseJob } = require('../lib/teletalkWatch');
const { mapDbJobToFrontend } = require('../lib/catalog');

// Trimmed real payload (field shapes preserved) — two posts of one organisation
// plus a second organisation, exactly like the live /api/v1/govt-jobs/list.
const payload = {
  status: 'success',
  count: 3,
  govtJobs: [
    {
      id: 15864,
      job_title: 'Demonstrator (Workshop)',
      job_title_bn: 'ডেমোনেস্ট্রেটর (ওয়ার্কশপ)',
      job_id: 'GJOB15864',
      application_site: 'https://biwta.teletalk.com.bd/',
      vacancy: '01',
      published_date: '2026-12-22T04:00:00.000Z',
      deadline_date: '2027-01-20T11:00:00.000Z',
      organization_id: 274,
      job_utilities_govtorganization: {
        name: 'Bangladesh Inland Water Transport Authority BIWTA',
        name_bn: 'বাংলাদেশ অভ্যন্তরীণ নৌ-পরিবহন কর্তৃপক্ষ',
        short_name: 'BIWTA'
      }
    },
    {
      id: 15863,
      job_title: 'Instructor (Dredger)',
      job_title_bn: 'প্রশিক্ষক (ড্রেজার)',
      job_id: 'GJOB15863',
      application_site: 'https://biwta.teletalk.com.bd/',
      vacancy: '19',
      published_date: '2026-12-22T04:00:00.000Z',
      deadline_date: '2027-01-20T11:00:00.000Z',
      organization_id: 274,
      job_utilities_govtorganization: {
        name: 'Bangladesh Inland Water Transport Authority BIWTA',
        name_bn: 'বাংলাদেশ অভ্যন্তরীণ নৌ-পরিবহন কর্তৃপক্ষ',
        short_name: 'BIWTA'
      }
    },
    {
      id: 15500,
      job_title: 'Office Support Staff',
      job_title_bn: 'অফিস সহায়ক',
      job_id: 'GJOB15500',
      vacancy: '04',
      published_date: '2026-01-05T04:00:00.000Z',
      deadline_date: '2026-02-05T11:00:00.000Z',
      organization_id: 1193,
      job_utilities_govtorganization: {
        name: 'Directorate of July Mass Uprising(DJMU)',
        name_bn: 'জুলাই গণঅভ্যুত্থান অধিদপ্তর',
        short_name: 'DJMU'
      }
    }
  ]
};

function fakeFetch(body = payload, { status = 200 } = {}) {
  return async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
}

function createImportClient({ existing = [], missingColumns = false, failInsert = false } = {}) {
  const state = { rows: existing.map((id) => ({ external_id: id }) ), upserts: [], options: null };

  return {
    state,
    client: {
      from(table) {
        assert.equal(table, 'job_circulars');
        const ctx = { op: null };
        const builder = {
          select() { ctx.op = 'select'; return builder; },
          eq() { return builder; },
          range() { return builder; },
          upsert(rows, options) {
            ctx.op = 'upsert';
            state.upserts.push(...(Array.isArray(rows) ? rows : [rows]));
            state.options = options;
            return Promise.resolve(
              failInsert
                ? { error: { code: '23505', message: 'duplicate key' } }
                : { error: null }
            );
          },
          then(resolve, reject) {
            if (missingColumns) {
              return Promise.resolve({
                data: null,
                error: { code: '42703', message: 'column "source" does not exist' }
              }).then(resolve, reject);
            }
            return Promise.resolve({ data: state.rows, error: null }).then(resolve, reject);
          }
        };
        return builder;
      }
    }
  };
}

test('one Teletalk post becomes one public card, with the facts it actually has', () => {
  const job = normaliseJob(payload.govtJobs[0]);
  const row = mapTeletalkJobToCircular(job);

  assert.equal(row.title, 'ডেমোনেস্ট্রেটর (ওয়ার্কশপ)');
  assert.equal(row.title_en, 'Demonstrator (Workshop)');
  assert.equal(row.org, 'বাংলাদেশ অভ্যন্তরীণ নৌ-পরিবহন কর্তৃপক্ষ');
  assert.equal(row.short_name, 'BIWTA');
  assert.equal(row.vacancies, '১');
  assert.equal(row.vacancies_en, '1');
  assert.equal(row.start_date, '২২ ডিসেম্বর ২০২৬');
  assert.equal(row.end_en, '20 Jan 2027');
  assert.equal(row.fee, 99);
  assert.equal(row.job_code, 'GJOB15864');
  assert.equal(row.source, 'teletalk');
  assert.equal(row.external_id, 15864);
  assert.equal(row.official_url, 'https://biwta.teletalk.com.bd/');
  assert.equal(row.is_active, true);

  // Fields that only exist inside the circular PDF stay empty — never invented.
  assert.equal(row.salary, '');
  assert.equal(row.grade, '');
  assert.deepEqual(row.requirements, []);
  assert.equal(row.description, '');
});

test('dates render in the format the existing cards already show', () => {
  assert.equal(formatBnDate('2026-12-22T04:00:00.000Z'), '২২ ডিসেম্বর ২০২৬');
  assert.equal(formatEnDate('2027-01-20T11:00:00.000Z'), '20 Jan 2027');
  assert.equal(formatBnDate(null), '');
});

test('a post whose deadline has passed still imports, and its card says so', () => {
  const job = normaliseJob(payload.govtJobs[2]);
  const row = mapTeletalkJobToCircular(job, { now: new Date('2026-12-23T00:00:00.000Z') });
  assert.equal(row.status, 'soon'); // no invented 'expired' value the DB forbids

  const card = mapDbJobToFrontend({ ...row, id: 900 });
  assert.equal(card.expired, true);
  assert.equal(card.fee, 99);
  assert.equal(card.jobId, 'GJOB15500');
});

test('an upcoming post is not marked expired', () => {
  const job = normaliseJob(payload.govtJobs[1]);
  const row = mapTeletalkJobToCircular(job, { now: new Date('2026-12-23T00:00:00.000Z') });
  assert.equal(mapDbJobToFrontend({ ...row, id: 901 }).expired, false);
});

test('rows without a usable id or title are skipped instead of creating junk cards', () => {
  assert.equal(mapTeletalkJobToCircular({ externalId: 'x', title: 'Nope' }), null);
  assert.equal(mapTeletalkJobToCircular({ externalId: 5, title: '   ' }), null);
});

test('a dry run reports what would be added and writes nothing', async () => {
  const { client, state } = createImportClient({ existing: [15864] });
  const summary = await importTeletalkJobs({ client, fetchImpl: fakeFetch(), dryRun: true, logger: {} });

  assert.equal(summary.ok, true);
  assert.equal(summary.total, 3);
  assert.equal(summary.existing, 1);
  assert.equal(summary.wouldInsert, 2);
  assert.equal(summary.inserted, 0);
  assert.equal(state.upserts.length, 0);
  assert.equal(summary.preview.length, 2);
});

test('the real import writes one row per new post and never duplicates', async () => {
  const { client, state } = createImportClient({ existing: [15864] });
  const summary = await importTeletalkJobs({ client, fetchImpl: fakeFetch(), logger: {} });

  assert.equal(summary.ok, true);
  assert.equal(summary.inserted, 2);
  assert.equal(summary.existing, 1);
  assert.deepEqual(state.upserts.map((row) => row.external_id).sort(), [15500, 15863]);
  assert.equal(state.options.onConflict, 'source,external_id');
  assert.equal(state.options.ignoreDuplicates, true, 're-running must not clobber a price the admin edited');
});

test('a custom fee is applied when the admin picks another default', async () => {
  const { client, state } = createImportClient();
  await importTeletalkJobs({ client, fetchImpl: fakeFetch(), fee: 149, logger: {} });
  assert.ok(state.upserts.every((row) => row.fee === 149));
});

test('a missing column is reported as migration_pending, not a crash', async () => {
  const { client } = createImportClient({ missingColumns: true });
  const summary = await importTeletalkJobs({ client, fetchImpl: fakeFetch(), logger: {} });

  assert.equal(summary.ok, false);
  assert.equal(summary.status, 'migration_pending');
  assert.match(summary.detail, /run the import SQL/i);
});

test('an upstream failure is reported without touching the public table', async () => {
  const { client, state } = createImportClient();
  const summary = await importTeletalkJobs({ client, fetchImpl: fakeFetch({}, { status: 503 }), logger: {} });

  assert.equal(summary.status, 'fetch_failed');
  assert.equal(state.upserts.length, 0);
});

test('an insert error is surfaced instead of a half-finished import', async () => {
  const { client } = createImportClient({ failInsert: true });
  const summary = await importTeletalkJobs({ client, fetchImpl: fakeFetch(), logger: {} });

  assert.equal(summary.ok, false);
  assert.equal(summary.status, 'insert_failed');
});

test('the dashboard can show how many cards the public site actually has', async () => {
  const client = {
    from() {
      const builder = {
        select() { return builder; },
        eq() { return Promise.resolve({ count: 4, error: null }); },
        then(resolve) { return Promise.resolve({ count: 11, error: null }).then(resolve); }
      };
      return builder;
    }
  };

  const counts = await countPublicCards(client);
  assert.equal(counts.available, true);
  assert.equal(counts.total, 11);
  assert.equal(counts.imported, 4);
});

test('a broken count query degrades instead of breaking the dashboard', async () => {
  const client = { from: () => ({ select: () => ({ then: (resolve) => Promise.resolve({ count: null, error: { code: '42P01' } }).then(resolve) }) }) };
  const counts = await countPublicCards(client);
  assert.equal(counts.available, false);
  assert.equal(counts.imported, 0);
});

test('the downloadable SQL has the same rows, is idempotent, and escapes quotes', () => {
  const jobs = [
    {
      ...payload.govtJobs[0],
      job_title: "Officer's Assistant"
    }
  ];
  const { sql, rows } = buildImportSqlFromJobs(jobs.map(normaliseJob).filter(Boolean));

  assert.equal(rows, 1);
  assert.match(sql, /insert into public\.job_circulars/);
  assert.match(sql, /on conflict do nothing;/);
  assert.match(sql, /'teletalk'/);
  assert.match(sql, /, 99, /);
  assert.match(sql, /Officer''s Assistant/, 'a single quote must be doubled, not dropped');
  assert.match(sql, /'GJOB15864'/);
});

test('an empty listing produces a harmless comment instead of broken SQL', () => {
  const { sql, rows } = buildImportSqlFromJobs([]);
  assert.equal(rows, 0);
  assert.match(sql, /কিছুই নেই/);
  assert.ok(!sql.includes('insert into'));
});
