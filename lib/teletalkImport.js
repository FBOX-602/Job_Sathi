'use strict';

/**
 * Teletalk (AllJobs) → `job_circulars` mapping.
 *
 * The government portal exposes one row per *post* (e.g. "Driver", "মালী"), and
 * the admin asked for every post to become its own card on the public site —
 * not one card per organisation. So nothing is grouped here.
 *
 * What the public list API actually gives us (probed against the live endpoint):
 *   id, job_title, job_title_bn, job_id (GJOB…), application_site, vacancy,
 *   vacancy_not_specific, published_date, deadline_date, organization_id,
 *   job_utilities_govtorganization { name, name_bn, short_name, website }
 *
 * What it does NOT give: salary/grade, age limit, experience, application fee,
 * requirements. Those only exist inside the original circular PDF, so the rows
 * we create leave those columns empty and link to the official notice instead
 * of inventing values.
 */

const { jobPortalUrl, SOURCE_LABEL } = require('./teletalkWatch');

const BN_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];
const BN_MONTHS = ['জানুয়ারি', 'ফেব্রুয়ারি', 'মার্চ', 'এপ্রিল', 'মে', 'জুন', 'জুলাই', 'আগস্ট', 'সেপ্টেম্বর', 'অক্টোবর', 'নভেম্বর', 'ডিসেম্বর'];
const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Public rows are marked so the panel can tell auto-imported cards apart. */
const IMPORT_SOURCE = 'teletalk';
const DEFAULT_FEE = 99;

function toBengaliDigits(value) {
  return String(value ?? '').replace(/\d/g, (digit) => BN_DIGITS[Number(digit)]);
}

function dhakaParts(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const shifted = new Date(date.getTime() + 6 * 60 * 60 * 1000);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth(), day: shifted.getUTCDate() };
}

/** "২০ জানুয়ারি ২০২৭" — the display format the existing cards already use. */
function formatBnDate(value) {
  const parts = dhakaParts(value);
  if (!parts) return '';
  return `${toBengaliDigits(parts.day)} ${BN_MONTHS[parts.month]} ${toBengaliDigits(parts.year)}`;
}

/** "20 Jan 2027" */
function formatEnDate(value) {
  const parts = dhakaParts(value);
  if (!parts) return '';
  return `${parts.day} ${EN_MONTHS[parts.month]} ${parts.year}`;
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function cleanVacancy(value) {
  const raw = cleanText(value);
  if (!raw) return '';
  // "04" -> "4" reads better on a card; keep anything non-numeric untouched.
  const numeric = Number(raw.replace(/[^\d]/g, ''));
  if (!raw.match(/\d/)) return raw;
  return String(numeric || raw);
}

function shortFrom(orgName, explicit) {
  const short = cleanText(explicit);
  if (short) return short.slice(0, 12);
  const words = cleanText(orgName).split(' ').filter(Boolean);
  if (!words.length) return 'GOV';
  return words[0].slice(0, 12);
}

function isPast(value, now = new Date()) {
  const deadline = new Date(value);
  if (Number.isNaN(deadline.getTime())) return false;
  // The deadline day counts: a post stays open until 23:59:59 Dhaka time.
  const endOfDayDhaka = new Date(deadline.getTime() + 6 * 60 * 60 * 1000);
  endOfDayDhaka.setUTCHours(23, 59, 59, 999);
  return endOfDayDhaka.getTime() - 6 * 60 * 60 * 1000 < now.getTime();
}

/**
 * One Teletalk post -> one `job_circulars` row.
 * Returns null for rows that cannot become a safe card (no title / no id).
 */
function mapTeletalkJobToCircular(job, { fee = DEFAULT_FEE, now = new Date() } = {}) {
  if (!job || !Number.isInteger(job.externalId) || !cleanText(job.title)) return null;

  const orgName = cleanText(job.orgName) || 'সরকারি প্রতিষ্ঠান';
  const orgNameBn = cleanText(job.orgNameBn) || orgName;
  const title = cleanText(job.title);
  const titleBn = cleanText(job.titleBn) || title;
  const short = shortFrom(orgName, job.shortName);
  const vacancy = cleanVacancy(job.vacancy);
  const startBn = formatBnDate(job.publishedAt);
  const endBn = formatBnDate(job.deadlineAt);
  const startEn = formatEnDate(job.publishedAt);
  const endEn = formatEnDate(job.deadlineAt);
  const officialUrl = job.applicationSite || job.url || jobPortalUrl(job.orgId, job.externalId);
  const expired = isPast(job.deadlineAt, now);

  return {
    org: orgNameBn,
    org_en: orgName,
    short_name: short,
    short_en: short,
    title: titleBn,
    title_en: title,
    ministry: '',
    ministry_en: '',
    category: 'admin',
    vacancies: vacancy ? toBengaliDigits(vacancy) : '',
    vacancies_en: vacancy,
    grade: '',
    grade_en: '',
    salary: '',
    salary_en: '',
    start_date: startBn,
    start_en: startEn,
    end_date: endBn,
    end_en: endEn,
    deadline: endBn,
    deadline_en: endEn,
    status: expired ? 'soon' : 'open',
    fee: Number.isFinite(fee) ? fee : DEFAULT_FEE,
    description: '',
    description_en: '',
    requirements: [],
    requirements_en: [],
    duties: '',
    duties_en: '',
    official_url: officialUrl,
    is_active: true,
    // Permanent Teletalk identifiers: the card shows the real GJOB code and a
    // re-import can never create a duplicate row.
    job_code: cleanText(job.jobCode) || `GJOB${job.externalId}`,
    source: IMPORT_SOURCE,
    external_id: job.externalId,
    source_url: jobPortalUrl(job.orgId, job.externalId),
    source_label: SOURCE_LABEL
  };
}

/** Banner copy reused by the API response and the dashboard toast. */
function describeImport(summary) {
  const parts = [
    `total=${summary.total}`,
    `inserted=${summary.inserted}`,
    `existing=${summary.existing}`,
    `skipped=${summary.skipped}`
  ];
  return `[teletalk-import] ${parts.join(' ')}`;
}

module.exports = {
  IMPORT_SOURCE,
  DEFAULT_FEE,
  formatBnDate,
  formatEnDate,
  toBengaliDigits,
  mapTeletalkJobToCircular,
  describeImport
};
