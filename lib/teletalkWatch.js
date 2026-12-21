'use strict';

/**
 * Teletalk / AllJobs government circular watcher — pure logic only.
 *
 * The public listing page (https://alljobs.teletalk.com.bd/jobs/government)
 * is a React app, so scraping HTML would be brittle. The same page is backed
 * by a public JSON endpoint that returns every government job post:
 *
 *   GET https://alljobs.teletalk.com.bd/api/v1/govt-jobs/list
 *   { status, count, govtJobs: [ { id, job_title, job_title_bn, vacancy,
 *       published_date, deadline_date, organization_id,
 *       job_utilities_govtorganization: { id, name, name_bn, short_name } } ] }
 *
 * One Teletalk "circular" is an organisation + publication date and can hold
 * many posts, so notifications are grouped per circular while de-duplication
 * happens on the post id (the only stable identifier the API exposes).
 *
 * Nothing in this module touches the network, the database or Express: every
 * function is deterministic so it can be unit tested against a saved payload.
 */

const PORTAL_ORIGIN = 'https://alljobs.teletalk.com.bd';
const LIST_PATH = '/api/v1/govt-jobs/list';
const DEFAULT_LIST_URL = `${PORTAL_ORIGIN}${LIST_PATH}`;
const SOURCE_LABEL = 'AllJobs by Teletalk';
const UNKNOWN_CIRCULAR = 'unknown';

function text(value, max = 240) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function positiveInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function isoOrNull(value) {
  const raw = text(value, 40);
  if (!raw) return null;
  const stamp = Date.parse(raw);
  return Number.isNaN(stamp) ? null : new Date(stamp).toISOString();
}

/** Teletalk exposes no per-post URL, so build the portal's own detail link. */
function jobPortalUrl(orgId, jobId) {
  if (!jobId) return '';
  if (!orgId) return `${PORTAL_ORIGIN}/jobs/government?jobId=${jobId}`;
  return `${PORTAL_ORIGIN}/jobs/government/${orgId}?jobId=${jobId}`;
}

/** YYYY-MM-DD in Asia/Dhaka — the day a circular was published. */
function dhakaDayKey(value) {
  if (!value) return UNKNOWN_CIRCULAR;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return UNKNOWN_CIRCULAR;
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Dhaka',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/** One raw API entry -> a flat, validated record. */
function normaliseJob(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const externalId = positiveInt(raw.id);
  if (!externalId) return null;

  const organisation = raw.job_utilities_govtorganization || {};
  const orgId = positiveInt(raw.organization_id) || positiveInt(organisation.id);
  const title = text(raw.job_title);
  const titleBn = text(raw.job_title_bn);
  if (!title && !titleBn) return null;

  const publishedAt = isoOrNull(raw.published_date) || isoOrNull(raw.created_at);
  const deadlineAt = isoOrNull(raw.deadline_date);

  return {
    externalId,
    orgId,
    orgName: text(organisation.name) || text(raw.organization_name),
    orgNameBn: text(organisation.name_bn),
    shortName: text(organisation.short_name, 32),
    title: title || titleBn,
    titleBn: titleBn || title,
    jobCode: text(raw.job_id, 32),
    vacancy: text(raw.vacancy, 24),
    publishedAt,
    deadlineAt,
    url: jobPortalUrl(orgId, externalId),
    applicationSite: text(raw.application_site, 300),
    publishedKey: dhakaDayKey(publishedAt)
  };
}

/** Accept the API payload (or a bare array) and return clean records. */
function extractJobs(payload) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.govtJobs)
      ? payload.govtJobs
      : Array.isArray(payload?.data)
        ? payload.data
        : null;

  if (!list) return [];

  const seen = new Set();
  const jobs = [];
  for (const raw of list) {
    const job = normaliseJob(raw);
    if (!job || seen.has(job.externalId)) continue;
    seen.add(job.externalId);
    jobs.push(job);
  }
  return jobs;
}

function circularKey(job) {
  const org = job.orgId ? `org-${job.orgId}` : `org-${text(job.orgName, 60) || 'unknown'}`;
  return `${org}@${job.publishedKey || UNKNOWN_CIRCULAR}`;
}

/**
 * Group posts into circulars. `allJobs` supplies the full post list (so a
 * notification lists every post of the circular); `newIds` decides whether
 * each circular is new.
 */
function groupCirculars(jobs, { newIds = new Set() } = {}) {
  const buckets = new Map();

  for (const job of jobs) {
    const key = circularKey(job);
    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        orgId: job.orgId,
        orgName: job.orgName,
        orgNameBn: job.orgNameBn,
        shortName: job.shortName,
        publishedAt: job.publishedAt,
        deadlineAt: job.deadlineAt,
        publishedKey: job.publishedKey,
        posts: [],
        newIds: [],
        url: job.url,
        portalUrl: `${PORTAL_ORIGIN}/jobs/government`
      });
    }

    const bucket = buckets.get(key);
    bucket.posts.push(job);
    if (newIds.has(job.externalId)) bucket.newIds.push(job.externalId);
    if (!bucket.orgName && job.orgName) bucket.orgName = job.orgName;
    if (!bucket.orgNameBn && job.orgNameBn) bucket.orgNameBn = job.orgNameBn;
    if (!bucket.deadlineAt && job.deadlineAt) bucket.deadlineAt = job.deadlineAt;
    if (!bucket.publishedAt && job.publishedAt) bucket.publishedAt = job.publishedAt;
  }

  return [...buckets.values()]
    .map((bucket) => ({
      ...bucket,
      totalPosts: bucket.posts.length,
      newPostCount: bucket.newIds.length,
      isNew: bucket.newIds.length > 0
    }))
    .sort((a, b) => {
      if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
      return Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0);
    });
}

/** Split fresh vs already-seen posts. */
function partitionNew(seenIds, jobs) {
  const seen = seenIds instanceof Set ? seenIds : new Set(seenIds || []);
  const fresh = [];
  let known = 0;
  for (const job of jobs) {
    if (seen.has(job.externalId)) known += 1;
    else fresh.push(job);
  }
  return { fresh, known };
}

// --------------------------------------------------------------- formatting

const BN_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];

function toBengaliDigits(value) {
  return String(value).replace(/\d/g, (digit) => BN_DIGITS[Number(digit)]);
}

function formatDateBn(iso) {
  if (!iso) return 'ঘোষিত হয়নি';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'ঘোষিত হয়নি';
  try {
    const formatted = new Intl.DateTimeFormat('bn-BD', {
      timeZone: 'Asia/Dhaka',
      day: 'numeric',
      month: 'long',
      year: 'numeric'
    }).format(date);
    return toBengaliDigits(formatted.replace(/^(\d+)\s/, '$1 ').replace(/,/g, ''));
  } catch {
    return toBengaliDigits(date.toISOString().slice(0, 10));
  }
}

function formatDateEn(iso) {
  if (!iso) return 'not announced';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'not announced';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Dhaka',
      day: '2-digit',
      month: 'short',
      year: 'numeric'
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeMarkdown(value) {
  return String(value ?? '').replace(/([_*`[\]()])/g, '\\$1');
}

/**
 * One Telegram (HTML) message per circular.
 * `limit` caps the number of posts listed so a huge circular stays readable.
 */
function formatCircularMessage(circular, { limit = 6 } = {}) {
  const name = circular.orgNameBn || circular.orgName || circular.shortName || 'অজানা প্রতিষ্ঠান';
  const lines = [
    '🆕 <b>নতুন সরকারি সার্কুলার</b>',
    '',
    `🏛️ <b>${escapeHtml(name)}</b>`,
    circular.orgNameBn && circular.orgName
      ? `🔤 ${escapeHtml(circular.orgName)}`
      : null,
    `📅 প্রকাশ: ${formatDateBn(circular.publishedAt)}`,
    `⏳ আবেদনের শেষ তারিখ: <b>${formatDateBn(circular.deadlineAt)}</b>`,
    `📌 পদ: ${toBengaliDigits(circular.totalPosts)}টি${circular.newPostCount ? ` (নতুন ${toBengaliDigits(circular.newPostCount)}টি)` : ''}`
  ].filter(Boolean);

  const posts = circular.posts.slice(0, limit);
  for (const post of posts) {
    const title = post.titleBn || post.title;
    const vacancy = post.vacancy ? ` (${toBengaliDigits(post.vacancy)} জন)` : '';
    lines.push(`• ${escapeHtml(title)}${escapeHtml(vacancy)}`);
  }
  if (circular.totalPosts > posts.length) {
    lines.push(`• …আরও ${toBengaliDigits(circular.totalPosts - posts.length)}টি পদ`);
  }

  if (circular.url) lines.push('', `🔗 <a href="${escapeHtml(circular.url)}">মূল সার্কুলার দেখুন</a>`);
  if (circular.portalUrl) lines.push(`🔗 <a href="${escapeHtml(circular.portalUrl)}">সব সার্কুলার (AllJobs)</a>`);

  return lines.join('\n');
}

/** Plain-text twin (used for email/log/fallback channels). */
function formatCircularText(circular, { limit = 6 } = {}) {
  return formatCircularMessage(circular, { limit })
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/**
 * Telegram rejects bodies over 4096 characters, so long circular lists are
 * chunked into several messages instead of silently failing.
 */
function chunkMessages(messages, maxLength = 3800) {
  const out = [];
  for (const message of messages) {
    if (message.length <= maxLength) {
      out.push(message);
      continue;
    }
    let buffer = '';
    for (const line of message.split('\n')) {
      if ((buffer + '\n' + line).length > maxLength) {
        if (buffer) out.push(buffer);
        buffer = line.slice(0, maxLength);
      } else {
        buffer = buffer ? `${buffer}\n${line}` : line;
      }
    }
    if (buffer) out.push(buffer);
  }
  return out;
}

function buildCircularMessages(circulars, options = {}) {
  return chunkMessages(circulars.map((circular) => formatCircularMessage(circular, options)));
}

module.exports = {
  PORTAL_ORIGIN,
  LIST_PATH,
  DEFAULT_LIST_URL,
  SOURCE_LABEL,
  UNKNOWN_CIRCULAR,
  text,
  positiveInt,
  isoOrNull,
  jobPortalUrl,
  dhakaDayKey,
  normaliseJob,
  extractJobs,
  circularKey,
  groupCirculars,
  partitionNew,
  toBengaliDigits,
  formatDateBn,
  formatDateEn,
  escapeHtml,
  escapeMarkdown,
  formatCircularMessage,
  formatCircularText,
  chunkMessages,
  buildCircularMessages
};
