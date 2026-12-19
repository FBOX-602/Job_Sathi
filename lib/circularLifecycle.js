'use strict';

/**
 * Circular lifecycle: turn the free-text start/end dates that the admin panel
 * writes into `job_circulars` into a status the dashboard can act on.
 *
 * The columns are `text`, and the panel stores *localised display strings*:
 *   start_date = "২০ ডিসেম্বর ২০২৬"    end_en = "20 Dec 2026"
 *   (see job-Shatha-admin/importer/mapper.js → formatDateBn / formatDateEn)
 * Administrators also type free text, so the parser accepts ISO, D/M/Y,
 * D Month YYYY (Bangla or English), and Month D, YYYY.
 *
 * Everything is evaluated in Asia/Dhaka (UTC+6, no DST). A post stays open
 * until 23:59:59.999 Dhaka time on its end date — the deadline day counts.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DHAKA_OFFSET_MS = 6 * HOUR_MS; // Asia/Dhaka has been UTC+6 since 2009.

const STATUS = Object.freeze({
  ACTIVE: 'active',
  EXPIRING_SOON: 'expiring_soon',
  EXPIRED: 'expired',
  UPCOMING: 'upcoming',
  UNSCHEDULED: 'unscheduled',
  CLOSED: 'closed',
  ARCHIVED: 'archived'
});

const EXPIRY_WARNING_HOURS = 24;

const BN_DIGITS = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' };

const BN_MONTHS = [
  'জানুয়ারি',
  'ফেব্রুয়ারি',
  'মার্চ',
  'এপ্রিল',
  'মে',
  'জুন',
  'জুলাই',
  'আগস্ট',
  'সেপ্টেম্বর',
  'অক্টোবর',
  'নভেম্বর',
  'ডিসেম্বর'
];

const EN_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Bangla text varies between precomposed য় (U+09DF) and য + nukta (U+09BC). */
function normalizeBangla(value) {
  return String(value || '')
    .normalize('NFC')
    .replace(/\u09DF/g, '\u09AF') // য় → য
    .replace(/\u09BC/g, ''); // drop the nukta so both spellings match
}

function toAsciiDigits(value) {
  return String(value || '').replace(/[০-৯]/g, (digit) => BN_DIGITS[digit] || digit);
}

function monthFromName(name) {
  const raw = String(name || '').trim();
  if (!raw) return null;

  const bn = normalizeBangla(raw);
  for (let index = 0; index < BN_MONTHS.length; index += 1) {
    if (normalizeBangla(BN_MONTHS[index]) === bn) return index + 1;
  }

  const en = raw.toLowerCase().replace(/[.,]/g, '').trim();
  const exact = EN_MONTHS.indexOf(en);
  if (exact >= 0) return exact + 1;
  // "december" → "dec",  "sept" → "sep"
  const prefix = EN_MONTHS.findIndex(
    (month) => (en.length >= 3 && month.startsWith(en)) || (en.length >= 3 && en.startsWith(month))
  );
  return prefix >= 0 ? prefix + 1 : null;
}

function isRealDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1900 || year > 2200) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

function buildDate(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!isRealDate(y, m, d)) return null;
  const ymd = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return { y: y, m: m, d: d, ymd: ymd };
}

const MONTH_PATTERN = `[^\\s,]+`;

/**
 * Parse a date written the way the panel or an administrator writes it.
 * Returns { y, m, d, ymd } or null. Never throws.
 */
function parseCircularDate(value) {
  if (value === null || value === undefined) return null;
  const text = toAsciiDigits(String(value)).replace(/\s+/g, ' ').trim();
  if (!text) return null;

  const cleaned = text
    .replace(/[ই|ি]ং/g, '')
    .replace(/(খ্রিস্টাব্দ|খ্রিষ্টাব্দ|সন)/g, '')
    .replace(/[।|]/g, ' ')
    .trim();

  // 1) ISO: 2026-12-20 / 2026/12/20 / 2026.12.20
  let match = cleaned.match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (match) {
    const iso = buildDate(match[1], match[2], match[3]);
    if (iso) return iso;
  }

  // 2) Day-first: 20-12-2026 / 20/12/2026 / 20.12.2026 (Bangladesh convention)
  match = cleaned.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/);
  if (match) {
    const dmy = buildDate(match[3], match[2], match[1]);
    if (dmy) return dmy;
    const mdy = buildDate(match[3], match[1], match[2]);
    if (mdy) return mdy;
  }

  // 3) "20 Dec 2026" / "২০ ডিসেম্বর ২০২৬" / "20 December, 2026"
  match = cleaned.match(new RegExp(`\\b(\\d{1,2})\\s+(${MONTH_PATTERN})\\s*,?\\s*(\\d{4})\\b`));
  if (match) {
    const month = monthFromName(match[2]);
    if (month) {
      const date = buildDate(match[3], month, match[1]);
      if (date) return date;
    }
  }

  // 4) "Dec 20, 2026" / "December 20 2026"
  match = cleaned.match(new RegExp(`\\b(${MONTH_PATTERN})\\s+(\\d{1,2})\\s*,?\\s*(\\d{4})\\b`));
  if (match) {
    const month = monthFromName(match[1]);
    if (month) {
      const date = buildDate(match[3], month, match[2]);
      if (date) return date;
    }
  }

  // 5) Nothing else matched: look for a bare 8-digit stamp (20261220).
  match = cleaned.match(/\b(\d{4})(\d{2})(\d{2})\b/);
  if (match) return buildDate(match[1], match[2], match[3]);

  return null;
}

/** Calendar parts of an instant, as seen in Dhaka. */
function dhakaParts(nowMs = Date.now()) {
  const shifted = new Date(nowMs + DHAKA_OFFSET_MS);
  return {
    y: shifted.getUTCFullYear(),
    m: shifted.getUTCMonth() + 1,
    d: shifted.getUTCDate(),
    hours: shifted.getUTCHours(),
    minutes: shifted.getUTCMinutes(),
    ymd: shifted.toISOString().slice(0, 10)
  };
}

/** First instant (UTC ms) of a Dhaka calendar day. */
function dhakaDayStartUtc(date) {
  return Date.UTC(date.y, date.m - 1, date.d) - DHAKA_OFFSET_MS;
}

/** Last instant (UTC ms) of a Dhaka calendar day — the deadline still counts. */
function dhakaDayEndUtc(date) {
  return dhakaDayStartUtc(date) + DAY_MS - 1;
}

/** `YYYY-MM-DD` of an instant in Dhaka. */
function toDhakaYmd(ms) {
  return new Date(ms + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
}

function pickDate(...candidates) {
  for (const candidate of candidates) {
    const parsed = parseCircularDate(candidate);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Work out where a job_circulars row sits in its lifecycle right now.
 * `closed_at` / `archived_at` only exist after the lifecycle migration, so a
 * plain `is_active = false` is treated as closed too (pre-migration behaviour).
 */
function classifyCircular(row, nowMs = Date.now()) {
  const record = row || {};
  const start = pickDate(record.start_date, record.start_en);
  const end = pickDate(record.end_date, record.end_en, record.deadline, record.deadline_en);

  const archived = Boolean(record.archived_at);
  const closed = !archived && (Boolean(record.closed_at) || record.is_active === false);

  const startAt = start ? dhakaDayStartUtc(start) : null;
  const endAt = end ? dhakaDayEndUtc(end) : null;
  const hoursLeft = endAt === null ? null : (endAt - nowMs) / HOUR_MS;

  let status;
  if (archived) status = STATUS.ARCHIVED;
  else if (closed) status = STATUS.CLOSED;
  else if (endAt === null) status = STATUS.UNSCHEDULED;
  else if (nowMs > endAt) status = STATUS.EXPIRED;
  else if (startAt !== null && nowMs < startAt) status = STATUS.UPCOMING;
  else if (hoursLeft <= EXPIRY_WARNING_HOURS) status = STATUS.EXPIRING_SOON;
  else status = STATUS.ACTIVE;

  return {
    id: record.id,
    // Permanent code once the bulk-entry migration has run; legacy rows keep
    // their numeric id (#62) so nothing changes for them.
    jobCode: record.job_code || '',
    title: record.title || '',
    titleEn: record.title_en || '',
    org: record.org || '',
    orgEn: record.org_en || '',
    ministry: record.ministry || '',
    ministryEn: record.ministry_en || '',
    shortName: record.short_name || '',
    category: record.category || '',
    vacancies: record.vacancies || '',
    vacanciesEn: record.vacancies_en || '',
    grade: record.grade || '',
    gradeEn: record.grade_en || '',
    salary: record.salary || '',
    salaryEn: record.salary_en || '',
    fee: record.fee === null || record.fee === undefined ? null : Number(record.fee),
    qualification: record.qualification || '',
    qualificationEn: record.qualification_en || '',
    experience: record.experience || '',
    experienceEn: record.experience_en || '',
    description: record.description || '',
    descriptionEn: record.description_en || '',
    duties: record.duties || '',
    requirements: Array.isArray(record.requirements) ? record.requirements : [],
    officialUrl: record.official_url && record.official_url !== '#' ? record.official_url : '',
    pdfUrl: record.pdf_url || '',
    createdAt: record.created_at || null,
    closedAt: record.closed_at || null,
    archivedAt: record.archived_at || null,
    startDateText: record.start_date || record.start_en || '',
    endDateText: record.end_date || record.end_en || record.deadline || '',
    startYmd: start ? start.ymd : null,
    endYmd: end ? end.ymd : null,
    startAt,
    endAt,
    status,
    closed,
    archived,
    expired: endAt !== null && nowMs > endAt,
    hoursLeft: hoursLeft === null ? null : Math.round(hoursLeft * 10) / 10,
    daysLeft: hoursLeft === null ? null : Math.floor(hoursLeft / 24),
    endDateParsed: Boolean(end),
    startDateParsed: Boolean(start),
    updatedAt: record.updated_at || null
  };
}

function isOpen(item) {
  return item.status === STATUS.ACTIVE || item.status === STATUS.EXPIRING_SOON || item.status === STATUS.UPCOMING;
}

/** Counts for the dashboard summary cards. */
function summariseCirculars(items) {
  const summary = {
    total: items.length,
    active: 0,
    expiringSoon: 0,
    expired: 0,
    upcoming: 0,
    unscheduled: 0,
    closed: 0,
    archived: 0
  };

  for (const item of items) {
    switch (item.status) {
      case STATUS.ACTIVE:
        summary.active += 1;
        break;
      case STATUS.EXPIRING_SOON:
        summary.expiringSoon += 1;
        break;
      case STATUS.EXPIRED:
        summary.expired += 1;
        break;
      case STATUS.UPCOMING:
        summary.upcoming += 1;
        break;
      case STATUS.UNSCHEDULED:
        summary.unscheduled += 1;
        break;
      case STATUS.CLOSED:
        summary.closed += 1;
        break;
      case STATUS.ARCHIVED:
        summary.archived += 1;
        break;
      default:
        break;
    }
  }

  summary.open = summary.active + summary.expiringSoon + summary.upcoming;
  return summary;
}

/**
 * Alerts an administrator should see. `dueKey` makes them idempotent: the same
 * circular cannot produce the same alert twice, and extending the end date
 * produces a fresh one (that is intended — the new deadline deserves a reminder).
 */
function buildCircularAlerts(items) {
  const alerts = [];
  for (const item of items) {
    if (item.closed || item.archived) continue;
    if (!item.endYmd || item.hoursLeft === null) continue;

    if (item.status === STATUS.EXPIRED) {
      alerts.push({
        circularId: item.id,
        kind: 'expired',
        dueKey: item.endYmd,
        title: item.title
      });
      continue;
    }

    if (item.hoursLeft <= EXPIRY_WARNING_HOURS && item.hoursLeft > 0) {
      alerts.push({
        circularId: item.id,
        kind: 'expiring_soon',
        dueKey: item.endYmd,
        title: item.title
      });
    }
  }
  return alerts;
}

/** Rows that should disappear from the public site once their deadline passed. */
function shouldHideFromPublic(item) {
  return item.status === STATUS.EXPIRED || item.status === STATUS.ARCHIVED || item.status === STATUS.CLOSED;
}

module.exports = {
  STATUS,
  EXPIRY_WARNING_HOURS,
  parseCircularDate,
  dhakaParts,
  dhakaDayStartUtc,
  dhakaDayEndUtc,
  toDhakaYmd,
  classifyCircular,
  summariseCirculars,
  buildCircularAlerts,
  isOpen,
  shouldHideFromPublic,
  normalizeBangla,
  toAsciiDigits,
  monthFromName
};
