'use strict';

/**
 * Orchestrates one Teletalk watch run: fetch -> diff -> store -> notify.
 *
 * Design rules:
 *   - The very first run only records a baseline (no 400-message flood).
 *   - A post id is reported exactly once; the unique index on external_id is
 *     the second line of defence against duplicate reminders.
 *   - Without the migration the run still succeeds, but it reports
 *     `migration_pending` and sends nothing (no storage means no de-dupe).
 *   - Nothing is ever written to `job_circulars`: this feature only reminds
 *     the administrator, publishing stays a manual step.
 */

const {
  DEFAULT_LIST_URL,
  SOURCE_LABEL,
  extractJobs,
  groupCirculars,
  partitionNew,
  buildCircularMessages,
  formatCircularText,
  toBengaliDigits,
  dhakaDayKey
} = require('./teletalkWatch');
const store = require('./teletalkStore');

const USER_AGENT = 'JobSathi-TeletalkWatcher/1.0 (+https://myapplication.mdomar.com)';

async function fetchListing({ fetchImpl, listUrl, timeoutMs = 15000, logger } = {}) {
  const request = fetchImpl || globalThis.fetch;
  if (typeof request !== 'function') throw new Error('fetch is not available in this runtime.');

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const response = await request(listUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT
      },
      signal: controller ? controller.signal : undefined
    });

    if (!response.ok) {
      throw new Error(`Teletalk API responded with HTTP ${response.status}.`);
    }

    const payload = await response.json();
    if (payload && payload.status && payload.status !== 'success') {
      throw new Error(`Teletalk API returned status "${payload.status}".`);
    }
    return payload;
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('Teletalk API request timed out.');
    logger?.warn?.('[teletalk] fetch failed', { reason: error?.message });
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One retry keeps a transient Teletalk hiccup from wasting a day of checks. */
async function fetchListingWithRetry({ fetchImpl, listUrl, logger, attempts = 2 }) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetchListing({ fetchImpl, listUrl, logger });
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        logger?.warn?.('[teletalk] retrying fetch', { attempt, reason: error?.message });
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
  }
  throw lastError || new Error('Teletalk API request failed.');
}

function previewCirculars(circulars, limit = 10) {
  return circulars.slice(0, limit).map((circular) => ({
    key: circular.key,
    orgName: circular.orgName,
    orgNameBn: circular.orgNameBn,
    shortName: circular.shortName,
    publishedAt: circular.publishedAt,
    deadlineAt: circular.deadlineAt,
    url: circular.url,
    totalPosts: circular.totalPosts,
    newPostCount: circular.newPostCount,
    posts: circular.posts.map((post) => ({
      id: post.externalId,
      title: post.title,
      titleBn: post.titleBn,
      vacancy: post.vacancy,
      url: post.url
    }))
  }));
}

async function runTeletalkWatch({
  client,
  logger,
  notifier,
  fetchImpl,
  listUrl = process.env.TELETALK_LIST_URL || DEFAULT_LIST_URL,
  seed = false,
  dryRun = false,
  heartbeat = null,
  maxCirculars = 10,
  maxPostsPerMessage = 6,
  now = () => new Date()
} = {}) {
  const startedAt = now();
  const summary = {
    ok: true,
    source: SOURCE_LABEL,
    sourceUrl: listUrl,
    startedAt: startedAt.toISOString(),
    storage: 'database',
    baseline: false,
    dryRun: Boolean(dryRun),
    fetched: 0,
    fresh: 0,
    circulars: 0,
    notified: 0,
    heartbeatSent: false,
    status: 'ok',
    detail: '',
    telegram: notifier ? notifier.describe() : { channel: 'none', enabled: false, reason: 'no notifier' },
    items: []
  };

  function finish(status, detail = '') {
    summary.status = status;
    summary.detail = detail;
    summary.finishedAt = now().toISOString();
    if (!dryRun && client) {
      store
        .recordRun(client, {
          startedAt: summary.startedAt,
          finishedAt: summary.finishedAt,
          status,
          fetched: summary.fetched,
          fresh: summary.fresh,
          circulars: summary.circulars,
          notified: summary.notified,
          detail
        })
        .catch(() => {});
    }
    return summary;
  }

  const todayKey = dhakaDayKey(startedAt);

  /**
   * Opt-in daily ping: on a quiet day (or when Teletalk is unreachable) one
   * short message proves the watcher is alive. Never more than once per Dhaka
   * day — `heartbeat.lastDate` comes from teletalk_watch_settings.
   */
  async function maybeHeartbeat(kind) {
    if (!heartbeat?.enabled) return false;
    if (heartbeat.lastDate && heartbeat.lastDate === todayKey) return false;
    if (!notifier?.enabled) return false;
    if (dryRun) {
      summary.heartbeatSent = false;
      summary.heartbeatWouldSend = true;
      return false;
    }

    const lines = kind === 'fetch_failed'
      ? [
          '⚠️ <b>Teletalk চেক ব্যর্থ</b>',
          '',
          'আজকের স্বয়ংক্রিয় চেক চালানো যায়নি (সাইটে সমস্যা বা টাইমআউট)।',
          'পরের চেকে নিজে থেকেই আবার চেষ্টা হবে — আপনার কিছু করার নেই।',
          `🔎 উৎস: ${SOURCE_LABEL}`
        ]
      : [
          '✅ <b>Teletalk চেক সম্পন্ন</b>',
          '',
          'আজ কোনো নতুন সরকারি সার্কুলার নেই।',
          `📊 সর্বশেষ চেকে দেখা হয়েছে: ${toBengaliDigits(summary.fetched)}টি পদ`,
          `🔎 উৎস: ${SOURCE_LABEL}`
        ];

    const result = await notifier.send(lines.join('\n'));
    if (!result?.ok) return false;
    summary.heartbeatSent = true;
    summary.notified += 1;
    return true;
  }

  let payload;
  try {
    payload = await fetchListingWithRetry({ fetchImpl, listUrl, logger });
  } catch (error) {
    summary.ok = false;
    await maybeHeartbeat('fetch_failed');
    return finish('fetch_failed', error.message);
  }

  const jobs = extractJobs(payload);
  summary.fetched = jobs.length;

  if (!jobs.length) {
    summary.ok = false;
    return finish('empty_payload', 'Teletalk API returned no government jobs.');
  }

  const seen = await store.listSeenIds(client);
  summary.storage = seen.storage;

  if (seen.storage !== 'database') {
    // No storage -> no de-duplication, so nothing is sent. The dashboard shows
    // this state and the SQL file fixes it.
    summary.ok = false;
    const freshAll = jobs;
    summary.fresh = freshAll.length;
    summary.circulars = groupCirculars(freshAll).length;
    summary.items = previewCirculars(groupCirculars(freshAll, { newIds: new Set(freshAll.map((j) => j.externalId)) }));
    return finish('migration_pending', 'Run the Teletalk watch SQL, then check again.');
  }

  const { fresh, known } = partitionNew(seen.ids, jobs);
  summary.fresh = fresh.length;
  summary.known = known;

  const isBaseline = seed || seen.ids.size === 0;

  if (isBaseline) {
    summary.baseline = true;
    const recorded = dryRun ? { inserted: 0, storage: 'dry_run' } : await store.saveSeen(client, jobs);
    summary.storage = recorded.storage === 'skipped' ? summary.storage : recorded.storage;

    const circulars = groupCirculars(jobs);
    summary.circulars = circulars.length;
    summary.items = previewCirculars(circulars);

    if (!dryRun && notifier?.enabled) {
      const text = [
        '✅ <b>Teletalk নজরদারি চালু হয়েছে</b>',
        '',
        `এখন থেকে নতুন সরকারি সার্কুলার এলে এখানেই নোটিফিকেশন পাবেন।`,
        `📚 বর্তমানে রেকর্ড করা: ${toBengaliDigits(jobs.length)}টি পদ, ${toBengaliDigits(circulars.length)}টি সার্কুলার।`,
        `🔎 উৎস: ${SOURCE_LABEL}`
      ].join('\n');
      const result = await notifier.send(text);
      if (result.ok) summary.notified = 1;
    }

    return finish('baseline', `First run: recorded ${jobs.length} posts without alerts.`);
  }

  if (!fresh.length) {
    summary.circulars = 0;
    await maybeHeartbeat('no_new');
    return finish('no_new', 'No new circulars since the last run.');
  }

  const newIds = new Set(fresh.map((job) => job.externalId));
  const freshCirculars = groupCirculars(jobs, { newIds }).filter((circular) => circular.isNew);
  summary.circulars = freshCirculars.length;
  summary.items = previewCirculars(freshCirculars);

  const toNotify = freshCirculars.slice(0, maxCirculars);
  const messages = buildCircularMessages(toNotify, { limit: maxPostsPerMessage });

  let delivered = 0;
  let channel = 'dashboard';
  if (!dryRun && notifier?.enabled) {
    for (const message of messages) {
      const result = await notifier.send(message);
      if (result.ok) delivered += 1;
      else break;
    }
    if (delivered) channel = notifier.channel;
  }

  const notifiedAt = delivered ? new Date().toISOString() : null;
  if (!dryRun) {
    const recorded = await store.saveSeen(client, fresh, { notifiedAt, channel: notifiedAt ? channel : null });
    summary.storage = recorded.storage === 'skipped' ? summary.storage : recorded.storage;
    if (notifiedAt && fresh.length) {
      await store.markNotified(client, fresh.map((job) => job.externalId), { channel }).catch(() => {});
    }
  }

  summary.notified = delivered;
  if (dryRun) return finish('dry_run', `${fresh.length} new posts would be reported.`);
  if (!notifier?.enabled) return finish('stored_only', 'Telegram not configured; findings stored for the dashboard.');
  if (!delivered) return finish('notify_failed', 'Telegram rejected every message; findings stored for retry.');
  return finish('notified', `${delivered} Telegram message(s) sent.`);
}

/** Human-readable one-liner used by logs and the dashboard banner. */
function describeRun(summary) {
  const parts = [
    `status=${summary.status}`,
    `fetched=${summary.fetched}`,
    `fresh=${summary.fresh}`,
    `circulars=${summary.circulars}`,
    `notified=${summary.notified}`
  ];
  return `[teletalk] ${parts.join(' ')}`;
}

module.exports = {
  runTeletalkWatch,
  fetchListing,
  fetchListingWithRetry,
  previewCirculars,
  describeRun,
  formatCircularText,
  USER_AGENT
};
