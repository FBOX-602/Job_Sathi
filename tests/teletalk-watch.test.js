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

function createMockClient({ seen = [], missingTable = false, settings = null } = {}) {
  const state = { seen: seen.map((id) => ({ external_id: id })), runs: [], upserts: [], settings: settings ? { ...settings } : null };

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
    if (table === 'teletalk_watch_settings') {
      if (ctx.op === 'upsert') {
        state.settings = { ...ctx.payload.rows };
        return { data: null, error: null };
      }
      if (ctx.op === 'update') {
        state.settings = { ...(state.settings || {}), ...ctx.payload.patch };
        return { data: null, error: null };
      }
      return { data: state.settings, error: null };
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
        eq(column, value) { ctx.eq = { column, value }; return builder; },
        maybeSingle() { return Promise.resolve(response(table, ctx)); },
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

// ------------------------------------------------- Telegram setup (dashboard)

const {
  normaliseBotToken,
  normaliseChatId,
  maskToken,
  maskChatId,
  getBotIdentity,
  listRecentChats,
  sendTestMessage
} = require('../lib/telegram');
const store = require('../lib/teletalkStore');
const { resolveTelegramConfig } = require('../routes/teletalkRoutes');

const GOOD_TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

test('a token pasted from BotFather is accepted, with the usual copy/paste noise stripped', () => {
  assert.equal(normaliseBotToken(GOOD_TOKEN).token, GOOD_TOKEN);
  assert.equal(normaliseBotToken(`  ${GOOD_TOKEN}  `).token, GOOD_TOKEN);
  assert.equal(normaliseBotToken(`"${GOOD_TOKEN}"`).token, GOOD_TOKEN);
  assert.equal(normaliseBotToken(`bot${GOOD_TOKEN}`).token, GOOD_TOKEN);
  assert.equal(normaliseBotToken(`https://api.telegram.org/bot${GOOD_TOKEN}/getUpdates`).token, GOOD_TOKEN);
});

test('a malformed token is rejected with an actionable Bangla message', () => {
  const result = normaliseBotToken('12345:short');
  assert.equal(result.ok, false);
  assert.match(result.reason, /BotFather/);
  assert.equal(normaliseBotToken('').ok, false);
});

test('chat ids accept numbers and @channel names, and reject free text', () => {
  assert.equal(normaliseChatId(' 123456789 ').chatId, '123456789');
  assert.equal(normaliseChatId('-1001234567890').chatId, '-1001234567890');
  assert.equal(normaliseChatId('@jobsathi_alerts').ok, true);
  assert.equal(normaliseChatId('my chat').ok, false);
});

test('the dashboard payload never exposes the raw token', () => {
  const masked = maskToken(GOOD_TOKEN);
  assert.ok(!masked.includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'));
  assert.match(masked, /^123456789:•+Dsaw$/);
  assert.ok(!maskChatId('123456789').startsWith('123456789'));
});

test('discover reads the chats that messaged the bot, newest id per chat', async () => {
  const fetchImpl = async (url, options) => {
    const method = String(url).split('/').pop();
    if (method === 'getMe') {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { id: 1, username: 'jobsathi_bot', first_name: 'JobSathi' } }) };
    }
    assert.equal(method, 'getUpdates');
    assert.deepEqual(JSON.parse(options.body), { limit: 100, timeout: 0 });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        result: [
          { update_id: 1, message: { chat: { id: 555, type: 'private', first_name: 'Omar' } } },
          { update_id: 2, message: { chat: { id: 555, type: 'private', first_name: 'Omar' } } },
          { update_id: 3, message: { chat: { id: -100123, type: 'channel', title: 'Job Alerts' } } }
        ]
      })
    };
  };

  const identity = await getBotIdentity({ token: GOOD_TOKEN, fetchImpl });
  assert.equal(identity.ok, true);
  assert.equal(identity.bot.username, 'jobsathi_bot');

  const chats = await listRecentChats({ token: GOOD_TOKEN, fetchImpl });
  assert.equal(chats.chats.length, 2);
  assert.deepEqual(chats.chats.map((chat) => chat.id), [555, -100123]);
  assert.equal(chats.empty, false);
});

test('a 404 from Telegram is explained instead of leaking the raw error', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 404,
    json: async () => ({ ok: false, error_code: 404, description: 'Not Found' })
  });

  const identity = await getBotIdentity({ token: GOOD_TOKEN, fetchImpl });
  assert.equal(identity.ok, false);
  assert.equal(identity.reason, 'Not Found');
  assert.match(identity.hint, /BotFather/);

  const test = await sendTestMessage({ token: GOOD_TOKEN, chatId: '555', fetchImpl });
  assert.equal(test.ok, false);

  const notFound = await sendTestMessage({
    token: GOOD_TOKEN,
    chatId: '555',
    fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ ok: false, description: 'Bad Request: chat not found' }) })
  });
  assert.equal(notFound.ok, false);
  assert.match(notFound.hint, /চ্যাট আইডি ভুল/);
});

test('a discovered chat can be saved and sent a test message', async () => {
  const { client } = createMockClient({ missingTable: false });
  const saved = await store.saveSettings(client, { botToken: GOOD_TOKEN, chatId: '555', updatedBy: 'admin@example.com' });
  assert.equal(saved.ok, true);

  let sentBody = null;
  const fetchImpl = async (url, options) => {
    sentBody = JSON.parse(options.body);
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 9 } }) };
  };
  const result = await sendTestMessage({ token: GOOD_TOKEN, chatId: '555', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(sentBody.chat_id, '555');
  assert.equal(sentBody.parse_mode, 'HTML');
});

test('settings storage reports migration_pending before the SQL is run', async () => {
  const { client } = createMockClient({ missingTable: true });
  const read = await store.readSettings(client);
  assert.equal(read.storage, 'migration_pending');
  assert.equal(read.settings, null);

  const saved = await store.saveSettings(client, { botToken: GOOD_TOKEN, chatId: '555' });
  assert.equal(saved.ok, false);
  assert.equal(saved.storage, 'migration_pending');
});

test('the dashboard value wins over the env var, env is the fallback', async () => {
  const previousToken = process.env.TELEGRAM_BOT_TOKEN;
  const previousChat = process.env.TELEGRAM_CHAT_ID;
  process.env.TELEGRAM_BOT_TOKEN = GOOD_TOKEN;
  process.env.TELEGRAM_CHAT_ID = '999';

  try {
    const empty = createMockClient();
    const fromEnv = await resolveTelegramConfig(empty.client, {});
    assert.equal(fromEnv.source, 'env');
    assert.equal(fromEnv.chatId, '999');

    const saved = createMockClient({
      settings: { telegram_bot_token: GOOD_TOKEN, telegram_chat_id: '555', updated_at: '2026-12-22T00:00:00.000Z', updated_by: 'admin' }
    });
    const fromDb = await resolveTelegramConfig(saved.client, {});
    assert.equal(fromDb.source, 'dashboard');
    assert.equal(fromDb.chatId, '555');
    assert.equal(fromDb.updatedBy, 'admin');
  } finally {
    if (previousToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previousToken;
    if (previousChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = previousChat;
  }
});

test('notifier describe() reports where the credentials came from and masks them', () => {
  const { createTelegramNotifier } = require('../lib/telegram');
  const notifier = createTelegramNotifier({ token: GOOD_TOKEN, chatId: '555123456', source: 'dashboard' });
  const described = notifier.describe();
  assert.equal(described.enabled, true);
  assert.equal(described.source, 'dashboard');
  assert.ok(!described.token.includes('AAHdqTcv'));
  assert.ok(!described.chatId.includes('555123'));
});

// ------------------------------------------------- daily heartbeat ("still alive")

test('a quiet day sends one daily ping instead of silence', async () => {
  const { client } = createMockClient({ seen: [15847, 15846, 15841] });
  const notifier = fakeNotifier();

  const summary = await runTeletalkWatch({
    client,
    notifier,
    fetchImpl: fakeFetch(fixture),
    logger: {},
    heartbeat: { enabled: true, lastDate: null }
  });

  assert.equal(summary.status, 'no_new');
  assert.equal(summary.heartbeatSent, true);
  assert.equal(summary.notified, 1);
  assert.equal(notifier.sent.length, 1);
  assert.match(notifier.sent[0], /কোনো নতুন সরকারি সার্কুলার নেই/);
});

test('the daily ping never repeats on the same Dhaka day', async () => {
  const { client } = createMockClient({ seen: [15847, 15846, 15841] });
  const notifier = fakeNotifier();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

  const summary = await runTeletalkWatch({
    client,
    notifier,
    fetchImpl: fakeFetch(fixture),
    logger: {},
    heartbeat: { enabled: true, lastDate: today }
  });

  assert.equal(summary.status, 'no_new');
  assert.equal(summary.heartbeatSent, false);
  assert.equal(notifier.sent.length, 0);
});

test('the daily ping is off when the admin turns it off', async () => {
  const { client } = createMockClient({ seen: [15847, 15846, 15841] });
  const notifier = fakeNotifier();

  const summary = await runTeletalkWatch({
    client,
    notifier,
    fetchImpl: fakeFetch(fixture),
    logger: {},
    heartbeat: { enabled: false, lastDate: null }
  });

  assert.equal(summary.status, 'no_new');
  assert.equal(summary.heartbeatSent, false);
  assert.equal(notifier.sent.length, 0);
});

test('a dry run reports the ping it would send without sending it', async () => {
  const { client } = createMockClient({ seen: [15847, 15846, 15841] });
  const notifier = fakeNotifier();

  const summary = await runTeletalkWatch({
    client,
    notifier,
    fetchImpl: fakeFetch(fixture),
    logger: {},
    dryRun: true,
    heartbeat: { enabled: true, lastDate: null }
  });

  assert.equal(summary.heartbeatWouldSend, true);
  assert.equal(notifier.sent.length, 0);
});

test('when Teletalk is unreachable the daily ping says so instead of staying silent', async () => {
  const { client } = createMockClient({ seen: [15847] });
  const notifier = fakeNotifier();

  const summary = await runTeletalkWatch({
    client,
    notifier,
    fetchImpl: fakeFetch({}, { status: 503 }),
    logger: {},
    heartbeat: { enabled: true, lastDate: null }
  });

  assert.equal(summary.status, 'fetch_failed');
  assert.equal(summary.heartbeatSent, true);
  assert.match(notifier.sent[0], /চেক ব্যর্থ/);
});

test('a day with real news does not also send the "nothing new" ping', async () => {
  const { client } = createMockClient({ seen: [15846, 15841] });
  const notifier = fakeNotifier();

  const summary = await runTeletalkWatch({
    client,
    notifier,
    fetchImpl: fakeFetch(fixture),
    logger: {},
    heartbeat: { enabled: true, lastDate: null }
  });

  assert.equal(summary.status, 'notified');
  assert.equal(summary.heartbeatSent, false);
  assert.ok(notifier.sent.every((message) => !message.includes('কোনো নতুন সরকারি সার্কুলার নেই')));
});
