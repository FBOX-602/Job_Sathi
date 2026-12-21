'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  extractJobs,
  partitionNew,
  groupCirculars,
  formatCircularMessage,
  chunkMessages,
  normaliseJob,
  dhakaDayKey,
  jobPortalUrl
} = require('../lib/teletalkWatch');
const { runTeletalkWatch } = require('../lib/teletalkWatchRunner');

// Trimmed copy of a real AllJobs response (field shapes preserved).
const fixture = {
  status: 'success',
  count: 4,
  govtJobs: [
    {
      id: 15847,
      job_title: 'Office Support Staff',
      job_title_bn: 'অফিস সহায়ক',
      job_id: 'GJOB15847',
      application_site: 'https://djmu.teletalk.com.bd/',
      vacancy: '04',
      published_date: '2026-12-20T04:00:00.000Z',
      deadline_date: '2027-01-20T11:00:00.000Z',
      organization_id: 1193,
      created_at: '2026-12-20T08:04:01.702Z',
      job_utilities_govtorganization: {
        id: 1193,
        name: 'Directorate of July Mass Uprising(DJMU)',
        name_bn: 'জুলাই গণঅভ্যুত্থান অধিদপ্তর',
        short_name: 'DJMU'
      }
    },
    {
      id: 15846,
      job_title: 'Driver',
      job_title_bn: 'গাড়িচালক',
      vacancy: '02',
      published_date: '2026-12-20T04:00:00.000Z',
      deadline_date: '2027-01-20T11:00:00.000Z',
      organization_id: 1193,
      job_utilities_govtorganization: {
        id: 1193,
        name: 'Directorate of July Mass Uprising(DJMU)',
        name_bn: 'জুলাই গণঅভ্যুত্থান অধিদপ্তর',
        short_name: 'DJMU'
      }
    },
    {
      id: 15841,
      job_title: 'Office Support Staff',
      job_title_bn: 'অফিস সহায়ক',
      vacancy: '17',
      published_date: '2026-12-21T04:00:00.000Z',
      deadline_date: '2027-01-19T11:00:00.000Z',
      organization_id: 1194,
      job_utilities_govtorganization: {
        id: 1194,
        name: 'Customs Intelligence & Investigation Directorate(CIID)',
        name_bn: 'কাস্টমস গোয়েন্দা ও তদন্ত অধিদপ্তর',
        short_name: 'CIID'
      }
    },
    { id: 'not-a-number', job_title: 'Broken row' }
  ]
};

// --------------------------------------------------------------- mock client

function createMockClient({ seen = [], missingTable = false } = {}) {
  const state = { seen: seen.map((id) => ({ external_id: id })), runs: [], upserts: [] };

  function response(table, ctx) {
    if (missingTable) {
      return { data: null, error: { code: '42P01', message: `relation "public.${table}" does not exist` } };
    }
    if (table === 'teletalk_seen_jobs') {
      if (ctx.op === 'upsert') {
        const rows = ctx.payload.rows.filter(
          (row) => !state.seen.some((existing) => existing.external_id === row.external_id)
        );
        state.upserts.push(...rows);
        state.seen.push(...rows.map((row) => ({ external_id: row.external_id })));
        return { data: null, error: null };
      }
      if (ctx.op === 'update') return { data: null, error: null };
      const offset = ctx.rangeStart || 0;
      const slice = state.seen.slice(offset, offset + 1000);
      return { data: slice, error: null };
    }
    if (table === 'teletalk_watch_runs') {
      if (ctx.op === 'insert') {
        state.runs.push(ctx.payload.row);
        return { data: null, error: null };
      }
      return { data: state.runs.slice().reverse(), error: null };
    }
    return { data: null, error: null };
  }

  const client = {
    from(table) {
      const ctx = { op: null, payload: null };
      const builder = {
        select() { if (!ctx.op) ctx.op = 'select'; return builder; },
        order() { return builder; },
        limit() { return builder; },
        range(start) { ctx.rangeStart = start; return builder; },
        upsert(rows, options) { ctx.op = 'upsert'; ctx.payload = { rows, options }; return builder; },
        insert(row) { ctx.op = 'insert'; ctx.payload = { row }; return builder; },
        update(patch) { ctx.op = 'update'; ctx.payload = { patch }; return builder; },
        in() { return builder; },
        then(resolve, reject) {
          return Promise.resolve(response(table, ctx)).then(resolve, reject);
        }
      };
      return builder;
    }
  };

  return { client, state };
}

function fakeNotifier({ fail = false } = {}) {
  const sent = [];
  return {
    channel: 'telegram',
    enabled: true,
    sent,
    describe: () => ({ channel: 'telegram', enabled: true, reason: null }),
    async send(message) {
      if (fail) return { ok: false, reason: 'chat not found' };
      sent.push(message);
      return { ok: true };
    }
  };
}

function fakeFetch(payload, { status = 200 } = {}) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload
  });
}

// ------------------------------------------------------------------- parsing

test('extractJobs keeps valid posts and drops malformed rows', () => {
  const jobs = extractJobs(fixture);
  assert.equal(jobs.length, 3);

  const first = jobs.find((job) => job.externalId === 15847);
  assert.equal(first.orgId, 1193);
  assert.equal(first.titleBn, 'অফিস সহায়ক');
  assert.equal(first.vacancy, '04');
  assert.equal(first.publishedAt, '2026-12-20T04:00:00.000Z');
  assert.equal(first.deadlineAt, '2027-01-20T11:00:00.000Z');
  assert.equal(first.url, 'https://alljobs.teletalk.com.bd/jobs/government/1193?jobId=15847');
});

test('normaliseJob rejects rows without an id or a title', () => {
  assert.equal(normaliseJob({ id: 0, job_title: 'x' }), null);
  assert.equal(normaliseJob({ id: 12 }), null);
  assert.equal(normaliseJob(null), null);
});

test('jobPortalUrl always points at the official portal', () => {
  assert.equal(jobPortalUrl(1193, 15847), 'https://alljobs.teletalk.com.bd/jobs/government/1193?jobId=15847');
  assert.equal(jobPortalUrl(null, 15847), 'https://alljobs.teletalk.com.bd/jobs/government?jobId=15847');
});

test('dhakaDayKey buckets by Bangladesh date', () => {
  // 2026-12-20T04:00Z is 10:00 on 20 Dec in Dhaka; 2026-12-19T20:00Z is 02:00 on 20 Dec.
  assert.equal(dhakaDayKey('2026-12-20T04:00:00.000Z'), '2026-12-20');
  assert.equal(dhakaDayKey('2026-12-19T20:00:00.000Z'), '2026-12-20');
  assert.equal(dhakaDayKey(null), 'unknown');
});

// ---------------------------------------------------------------- de-duping

test('partitionNew only returns unseen post ids', () => {
  const jobs = extractJobs(fixture);
  const { fresh, known } = partitionNew(new Set([15847, 15846]), jobs);
  assert.equal(known, 2);
  assert.deepEqual(fresh.map((job) => job.externalId), [15841]);
});

test('groupCirculars groups posts per organisation and publication day', () => {
  const jobs = extractJobs(fixture);
  const newIds = new Set([15841]);
  const circulars = groupCirculars(jobs, { newIds });

  assert.equal(circulars.length, 2);
  const djm = circulars.find((circular) => circular.orgId === 1193);
  assert.equal(djm.totalPosts, 2);
  assert.equal(djm.newPostCount, 0);
  assert.equal(djm.isNew, false);

  const ciid = circulars.find((circular) => circular.orgId === 1194);
  assert.equal(ciid.isNew, true);
  assert.equal(ciid.newPostCount, 1);
  assert.ok(circulars[0].isNew, 'new circulars sort first');
});

// -------------------------------------------------------------- formatting

test('formatCircularMessage carries org, Bengali dates, posts and the portal link', () => {
  const jobs = extractJobs(fixture);
  const circular = groupCirculars(jobs, { newIds: new Set([15841]) }).find((item) => item.orgId === 1194);
  const message = formatCircularMessage(circular);

  assert.match(message, /কাস্টমস/);
  assert.match(message, /তদন্ত অধিদপ্তর/);
  assert.match(message, /২০২৭/);
  assert.match(message, /অফিস/);
  assert.match(message, /jobId=15841/);
  assert.match(message, /<b>/);
});

test('chunkMessages splits oversized bodies instead of dropping them', () => {
  const long = Array.from({ length: 400 }, (_, index) => `line ${index}`).join('\n');
  const chunks = chunkMessages([long], 2000);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 2000));
  assert.equal(chunks.join('\n').split('\n').length, 400);
});

// -------------------------------------------------------------------- runner

test('first run records a baseline and sends one confirmation message', async () => {
  const { client, state } = createMockClient();
  const notifier = fakeNotifier();

  const summary = await runTeletalkWatch({
    client,
    notifier,
    fetchImpl: fakeFetch(fixture),
    logger: { info() {}, warn() {} }
  });

  assert.equal(summary.status, 'baseline');
  assert.equal(summary.baseline, true);
  assert.equal(summary.fetched, 3);
  assert.equal(state.seen.length, 3, 'every post is stored so it never alerts later');
  assert.equal(notifier.sent.length, 1);
  assert.match(notifier.sent[0], /নজরদারি চালু/);
  assert.equal(state.runs.length, 1);
});

test('unchanged payload after the baseline produces no notification', async () => {
  const { client } = createMockClient({ seen: [15847, 15846, 15841] });
  const notifier = fakeNotifier();

  const summary = await runTeletalkWatch({ client, notifier, fetchImpl: fakeFetch(fixture), logger: {} });

  assert.equal(summary.status, 'no_new');
  assert.equal(summary.fresh, 0);
  assert.equal(notifier.sent.length, 0);
});

test('a brand-new post sends exactly one message with its details', async () => {
  const { client, state } = createMockClient({ seen: [15846, 15841] });
  const notifier = fakeNotifier();

  const summary = await runTeletalkWatch({ client, notifier, fetchImpl: fakeFetch(fixture), logger: {} });

  assert.equal(summary.status, 'notified');
  assert.equal(summary.fresh, 1);
  assert.equal(summary.circulars, 1);
  assert.equal(summary.notified, 1);
  assert.equal(notifier.sent.length, 1);
  assert.match(notifier.sent[0], /jobId=15847/);
  assert.match(notifier.sent[0], /অফিস/);
  assert.ok(state.upserts.some((row) => row.external_id === 15847));
});

test('a second run with the same new post does not notify twice', async () => {
  const { client } = createMockClient({ seen: [15846, 15841] });
  const notifier = fakeNotifier();
  await runTeletalkWatch({ client, notifier, fetchImpl: fakeFetch(fixture), logger: {} });
  const second = await runTeletalkWatch({ client, notifier, fetchImpl: fakeFetch(fixture), logger: {} });

  assert.equal(second.status, 'no_new');
  assert.equal(notifier.sent.length, 1, 'one notification only, never a repeat');
});

test('dry runs never write nor send', async () => {
  const { client, state } = createMockClient({ seen: [15846, 15841] });
  const notifier = fakeNotifier();

  const summary = await runTeletalkWatch({
    client,
    notifier,
    fetchImpl: fakeFetch(fixture),
    dryRun: true,
    logger: {}
  });

  assert.equal(summary.status, 'dry_run');
  assert.equal(notifier.sent.length, 0);
  assert.equal(state.seen.length, 2);
  assert.equal(state.runs.length, 0);
});

test('without the migration the run reports migration_pending and stays quiet', async () => {
  const { client } = createMockClient({ missingTable: true });
  const notifier = fakeNotifier();

  const summary = await runTeletalkWatch({ client, notifier, fetchImpl: fakeFetch(fixture), logger: {} });

  assert.equal(summary.status, 'migration_pending');
  assert.equal(summary.ok, false);
  assert.equal(summary.storage, 'migration_pending');
  assert.equal(notifier.sent.length, 0);
  assert.ok(summary.items.length > 0, 'the dashboard can still preview what would be found');
});

test('a failing Telegram send stores the finding for later instead of losing it', async () => {
  const { client, state } = createMockClient({ seen: [15846, 15841] });
  const notifier = fakeNotifier({ fail: true });

  const summary = await runTeletalkWatch({ client, notifier, fetchImpl: fakeFetch(fixture), logger: {} });

  assert.equal(summary.status, 'notify_failed');
  assert.equal(summary.notified, 0);
  assert.ok(state.upserts.some((row) => row.external_id === 15847));
});

test('an upstream failure is reported, not thrown', async () => {
  const { client } = createMockClient();
  const summary = await runTeletalkWatch({
    client,
    notifier: fakeNotifier(),
    fetchImpl: fakeFetch({}, { status: 503 }),
    logger: {}
  });

  assert.equal(summary.ok, false);
  assert.equal(summary.status, 'fetch_failed');
  assert.match(summary.detail, /503/);
});

test('an unconfigured Telegram channel still records findings', async () => {
  const { client, state } = createMockClient({ seen: [15846, 15841] });
  const notifier = { channel: 'telegram', enabled: false, describe: () => ({ enabled: false }), send: async () => ({ ok: false, skipped: true }) };

  const summary = await runTeletalkWatch({ client, notifier, fetchImpl: fakeFetch(fixture), logger: {} });

  assert.equal(summary.status, 'stored_only');
  assert.equal(summary.notified, 0);
  assert.ok(state.upserts.some((row) => row.external_id === 15847));
});
