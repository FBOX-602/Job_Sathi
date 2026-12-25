'use strict';

/**
 * Document converter: field catalogue + the non-destructive merge rules.
 *
 * Design rules (they are the whole point of this module):
 *   1. The OCR service may only ever write the fields the customer confirmed.
 *   2. An empty / missing value NEVER overwrites existing profile data.
 *   3. Unknown keys are dropped — the parser is not allowed to invent columns.
 *   4. `profiles.application_data` is merged key-by-key; every other key stays.
 *
 * The parser (Python) emits the exact input names used by `public/profile.html`,
 * so no translation table is needed between extraction and the profile form.
 */

const FIELD_GROUPS = [
  {
    id: 'personal',
    titleBn: 'ব্যক্তিগত তথ্য',
    titleEn: 'Personal information',
    fields: [
      'name',
      'nameBn',
      'fatherName',
      'fatherNameBn',
      'motherName',
      'motherNameBn',
      'spouseName',
      'dob',
      'gender',
      'nid',
      'birthReg',
      'passport',
      'nationality',
      'religion',
      'maritalStatus',
      'bloodGroup',
      'occupation',
      'deptStatus'
    ]
  },
  {
    id: 'contact',
    titleBn: 'যোগাযোগ',
    titleEn: 'Contact',
    fields: ['phone', 'confirmPhone', 'email']
  },
  {
    id: 'address',
    titleBn: 'ঠিকানা',
    titleEn: 'Address',
    fields: [
      'presentCareOf',
      'district',
      'presentVillage',
      'presentUpazila',
      'presentPostOffice',
      'presentPostCode',
      'permCareOf',
      'permDistrict',
      'permVillage',
      'permUpazila',
      'permPostOffice',
      'permPostCode'
    ]
  },
  {
    id: 'ssc',
    titleBn: 'SSC / সমমান',
    titleEn: 'SSC / equivalent',
    fields: ['sscExam', 'sscBoard', 'sscRoll', 'sscGroup', 'sscResultOnly', 'sscYear']
  },
  {
    id: 'hsc',
    titleBn: 'HSC / সমমান',
    titleEn: 'HSC / equivalent',
    fields: ['hscExam', 'hscBoard', 'hscRoll', 'hscGroup', 'hscResultOnly', 'hscYear']
  },
  {
    id: 'graduation',
    titleBn: 'স্নাতক',
    titleEn: 'Graduation',
    fields: ['gradExam', 'gradUniversity', 'gradSubject', 'gradResult', 'gradYear', 'gradDuration']
  },
  {
    id: 'masters',
    titleBn: 'স্নাতকোত্তর',
    titleEn: 'Masters',
    fields: ['mastersExam', 'mastersUniversity', 'mastersSubject', 'mastersResult', 'mastersYear', 'mastersDuration']
  },
  {
    id: 'work',
    titleBn: 'অভিজ্ঞতা',
    titleEn: 'Experience',
    fields: ['expOrganization', 'expDesignation', 'expEmployedOn', 'expAddress', 'expFrom', 'expTo']
  },
  {
    id: 'skills',
    titleBn: 'দক্ষতা',
    titleEn: 'Skills',
    fields: ['computerSkill', 'typingSpeed', 'stenoSpeed']
  }
];

const FIELD_LABELS = {
  name: { bn: 'আবেদনকারীর নাম (English)', en: 'Applicant name (English)' },
  nameBn: { bn: 'নাম (বাংলা)', en: 'Name (Bangla)' },
  fatherName: { bn: 'পিতার নাম (English)', en: "Father's name (English)" },
  fatherNameBn: { bn: 'পিতার নাম (বাংলা)', en: "Father's name (Bangla)" },
  motherName: { bn: 'মাতার নাম (English)', en: "Mother's name (English)" },
  motherNameBn: { bn: 'মাতার নাম (বাংলা)', en: "Mother's name (Bangla)" },
  spouseName: { bn: 'স্বামী/স্ত্রীর নাম', en: 'Spouse name' },
  dob: { bn: 'জন্ম তারিখ', en: 'Date of birth' },
  gender: { bn: 'লিঙ্গ', en: 'Gender' },
  nid: { bn: 'জাতীয় পরিচয়পত্র নম্বর', en: 'National ID' },
  birthReg: { bn: 'জন্ম নিবন্ধন নম্বর', en: 'Birth registration' },
  passport: { bn: 'পাসপোর্ট নম্বর', en: 'Passport' },
  phone: { bn: 'মোবাইল নম্বর', en: 'Mobile number' },
  email: { bn: 'ইমেইল', en: 'Email' },
  sscExam: { bn: 'পরীক্ষা', en: 'Examination' },
  sscBoard: { bn: 'বোর্ড', en: 'Board' },
  sscRoll: { bn: 'রোল নম্বর', en: 'Roll number' },
  sscGroup: { bn: 'বিভাগ', en: 'Group' },
  sscResultOnly: { bn: 'ফলাফল / জিপিএ', en: 'Result / GPA' },
  sscYear: { bn: 'পাসের সাল', en: 'Passing year' },
  hscExam: { bn: 'পরীক্ষা', en: 'Examination' },
  hscBoard: { bn: 'বোর্ড', en: 'Board' },
  hscRoll: { bn: 'রোল নম্বর', en: 'Roll number' },
  hscGroup: { bn: 'বিভাগ', en: 'Group' },
  hscResultOnly: { bn: 'ফলাফল / জিপিএ', en: 'Result / GPA' },
  hscYear: { bn: 'পাসের সাল', en: 'Passing year' },
  gradExam: { bn: 'ডিগ্রি', en: 'Degree' },
  gradUniversity: { bn: 'বিশ্ববিদ্যালয় / বোর্ড', en: 'University / board' },
  gradSubject: { bn: 'বিষয়', en: 'Subject' },
  gradResult: { bn: 'ফলাফল / CGPA', en: 'Result / CGPA' },
  gradYear: { bn: 'পাসের সাল', en: 'Passing year' },
  gradDuration: { bn: 'সময়কাল', en: 'Duration' },
  mastersExam: { bn: 'ডিগ্রি', en: 'Degree' },
  mastersUniversity: { bn: 'বিশ্ববিদ্যালয়', en: 'University' },
  mastersSubject: { bn: 'বিষয়', en: 'Subject' },
  mastersResult: { bn: 'ফলাফল / CGPA', en: 'Result / CGPA' },
  mastersYear: { bn: 'পাসের সাল', en: 'Passing year' },
  mastersDuration: { bn: 'সময়কাল', en: 'Duration' },
  expDesignation: { bn: 'পদবী', en: 'Designation' },
  expOrganization: { bn: 'প্রতিষ্ঠান', en: 'Organisation' },
  expEmployedOn: { bn: 'চাকরির ধরন', en: 'Employed on' },
  expAddress: { bn: 'অফিসের ঠিকানা', en: 'Office address' },
  expFrom: { bn: 'শুরুর তারিখ', en: 'From date' },
  expTo: { bn: 'শেষ তারিখ', en: 'To date' },

  nationality: { bn: 'জাতীয়তা', en: 'Nationality' },
  religion: { bn: 'ধর্ম', en: 'Religion' },
  maritalStatus: { bn: 'বৈবাহিক অবস্থা', en: 'Marital status' },
  bloodGroup: { bn: 'রক্তের গ্রুপ', en: 'Blood group' },
  occupation: { bn: 'পেশা', en: 'Occupation' },
  deptStatus: { bn: 'ক্যাডার / বিভাগীয় অবস্থা', en: 'Departmental status' },
  confirmPhone: { bn: 'বিকল্প মোবাইল', en: 'Alternative mobile' },

  presentCareOf: { bn: 'যত্নে (বর্তমান)', en: 'Care of (present)' },
  district: { bn: 'জেলা (বর্তমান)', en: 'District (present)' },
  presentVillage: { bn: 'গ্রাম / বাসা / রোড', en: 'Village / house / road' },
  presentUpazila: { bn: 'উপজেলা / থানা', en: 'Upazila / thana' },
  presentPostOffice: { bn: 'ডাকঘর', en: 'Post office' },
  presentPostCode: { bn: 'পোস্ট কোড', en: 'Post code' },
  permCareOf: { bn: 'যত্নে (স্থায়ী)', en: 'Care of (permanent)' },
  permDistrict: { bn: 'জেলা (স্থায়ী)', en: 'District (permanent)' },
  permVillage: { bn: 'গ্রাম / বাসা / রোড (স্থায়ী)', en: 'Village / house / road (permanent)' },
  permUpazila: { bn: 'উপজেলা / থানা (স্থায়ী)', en: 'Upazila / thana (permanent)' },
  permPostOffice: { bn: 'ডাকঘর (স্থায়ী)', en: 'Post office (permanent)' },
  permPostCode: { bn: 'পোস্ট কোড (স্থায়ী)', en: 'Post code (permanent)' },

  computerSkill: { bn: 'কম্পিউটার দক্ষতা', en: 'Computer skills' },
  typingSpeed: { bn: 'টাইপিং স্পিড', en: 'Typing speed' },
  stenoSpeed: { bn: 'সাঁটলিপি স্পিড', en: 'Steno speed' }
};

const FIELD_LIMITS = {
  dob: 10,
  email: 80,
  nid: 20,
  birthReg: 20,
  passport: 20,
  phone: 20,
  gender: 12,
  sscYear: 4,
  hscYear: 4,
  gradYear: 4,
  mastersYear: 4,
  expFrom: 10,
  expTo: 10,
  presentPostCode: 6,
  permPostCode: 6,
  bloodGroup: 3,
  maritalStatus: 12,
  nationality: 30,
  confirmPhone: 20
};

const DEFAULT_LIMIT = 140;

/** Profile form keys → `profiles` columns that mirror them. */
const COLUMN_MAP = {
  name: 'full_name',
  dob: 'date_of_birth',
  nid: 'nid_number',
  gender: 'gender',
  phone: 'mobile_number'
};

const ALL_FIELDS = FIELD_GROUPS.flatMap((group) => group.fields);
const FIELD_SET = new Set(ALL_FIELDS);

const STATUSES = new Set(['found', 'review', 'conflict', 'missing']);

/** Bengali (০-৯) and Arabic-Indic (٠-٩) digits → ASCII. */
const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';

function toAsciiDigits(text) {
  return String(text ?? '').replace(/[০-৯٠-٩]/g, (digit) => {
    const bn = BN_DIGITS.indexOf(digit);
    if (bn >= 0) return String(bn);
    return String(AR_DIGITS.indexOf(digit));
  });
}

function cleanValue(key, raw) {
  if (raw === null || raw === undefined) return '';
  const text = toAsciiDigits(raw).replace(/\s+/g, ' ').trim();
  if (!text) return '';

  const limit = FIELD_LIMITS[key] || DEFAULT_LIMIT;
  const clipped = text.slice(0, limit);

  if (key === 'dob') {
    // Only a real YYYY-MM-DD date is stored in the date column.
    return /^\d{4}-\d{2}-\d{2}$/.test(clipped) ? clipped : '';
  }
  if (key === 'email') return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clipped) ? clipped.toLowerCase() : '';
  if (key === 'gender') {
    const value = clipped.toLowerCase();
    if (value.startsWith('male') && !value.startsWith('female')) return 'Male';
    if (value.startsWith('female')) return 'Female';
    if (value.startsWith('other')) return 'Other';
    return '';
  }
  if (['nid', 'birthReg', 'phone'].includes(key)) {
    const digits = clipped.replace(/[^\d]/g, '');
    return digits.length >= 6 ? digits : '';
  }
  return clipped;
}

/**
 * Keep only known fields, with sane values.
 * @param {object} input map of field → value (strings)
 */
function sanitizeApproved(input) {
  const clean = {};
  if (!input || typeof input !== 'object') return clean;
  for (const [key, value] of Object.entries(input)) {
    if (!FIELD_SET.has(key)) continue;
    const normalised = cleanValue(key, value);
    if (!normalised) continue;
    clean[key] = normalised;
  }
  return clean;
}

/** Sanitise a draft coming from the OCR service before it is stored/served. */
function sanitizeDraft(draft) {
  const fields = {};
  const source = (draft && draft.fields) || {};
  for (const [key, entry] of Object.entries(source)) {
    if (!FIELD_SET.has(key) || !entry || typeof entry !== 'object') continue;
    const value = cleanValue(key, entry.value);
    if (!value) continue;
    const status = STATUSES.has(entry.status) ? entry.status : 'review';
    fields[key] = {
      value,
      status,
      confidence: Math.max(0, Math.min(1, Number(entry.confidence) || 0.5)),
      source: String(entry.source || '').slice(0, 80)
    };
  }

  const conflicts = {};
  const rawConflicts = (draft && draft.conflicts) || {};
  for (const [key, list] of Object.entries(rawConflicts)) {
    if (!FIELD_SET.has(key) || !Array.isArray(list)) continue;
    conflicts[key] = list
      .slice(0, 5)
      .map((item) => ({
        value: String(item?.value || '').slice(0, DEFAULT_LIMIT),
        source: String(item?.source || '').slice(0, 80)
      }))
      .filter((item) => item.value);
  }

  const experiences = (Array.isArray(draft?.experiences) ? draft.experiences : [])
    .map((entry) => ({
      organization: String(entry?.organization || '').slice(0, 140),
      designation: String(entry?.designation || '').slice(0, 120),
      address: String(entry?.address || '').slice(0, 160),
      employedOn: String(entry?.employedOn || '').slice(0, 40),
      from: String(entry?.from || '').slice(0, 10),
      to: String(entry?.to || '').slice(0, 10),
      current: Boolean(entry?.current),
      description: String(entry?.description || '').slice(0, 240),
      source: String(entry?.source || '').slice(0, 80)
    }))
    .filter((entry) => entry.organization || entry.designation)
    .slice(0, 10);

  return {
    fields,
    conflicts,
    experiences,
    warnings: Array.isArray(draft?.warnings) ? draft.warnings.slice(0, 10).map((w) => String(w).slice(0, 200)) : [],
    parserVersion: String(draft?.parserVersion || '').slice(0, 40)
  };
}

/**
 * Merge customer-approved values into the existing profile.
 *
 * @param {object} existingProfile row from `public.profiles` (may be {})
 * @param {object} approved sanitised map of field → value
 * @param {object} [options] { sessionId }
 * @returns {{columns: object, applicationData: object, applied: string[], skipped: string[]}}
 */
function mergeApprovedProfile(existingProfile, approved, options = {}) {
  const profile = existingProfile || {};
  const applicationData =
    profile.application_data && typeof profile.application_data === 'object' ? { ...profile.application_data } : {};

  const columns = {};
  const applied = [];
  const skipped = [];

  // Sanitise again here: this is the last line of defence before SQL.
  for (const [key, value] of Object.entries(sanitizeApproved(approved))) {
    if (!FIELD_SET.has(key) || !value) {
      skipped.push(key);
      continue;
    }

    // Never blank an existing value: the approved value must be non-empty
    // (guaranteed above) and is written to the form data as-is.
    applicationData[key] = value;
    applied.push(key);

    const column = COLUMN_MAP[key];
    if (column) columns[column] = value;
  }

  if (applied.length > 0 && options.sessionId) {
    // Provenance only — never used as profile content.
    applicationData._docConverter = {
      sessionId: String(options.sessionId),
      appliedAt: new Date().toISOString(),
      fields: applied.slice(0, 60)
    };
  }

  if (applied.length > 0) columns.application_data = applicationData;

  return { columns, applicationData, applied, skipped };
}

/** What the review UI needs to render: groups of fields with values + status. */
function buildReviewView(draft, existingProfile) {
  const fields = (draft && draft.fields) || {};
  const existingData =
    existingProfile?.application_data && typeof existingProfile.application_data === 'object'
      ? existingProfile.application_data
      : {};
  const existingCore = {
    name: existingProfile?.full_name || '',
    dob: existingProfile?.date_of_birth ? String(existingProfile.date_of_birth).slice(0, 10) : '',
    nid: existingProfile?.nid_number || '',
    gender: existingProfile?.gender || '',
    phone: existingProfile?.mobile_number || ''
  };

  return FIELD_GROUPS.map((group) => ({
    id: group.id,
    titleBn: group.titleBn,
    titleEn: group.titleEn,
    fields: group.fields.map((key) => {
      const entry = fields[key] || null;
      const current = existingData[key] || existingCore[key] || '';
      return {
        key,
        labelBn: FIELD_LABELS[key]?.bn || key,
        labelEn: FIELD_LABELS[key]?.en || key,
        suggested: entry?.value || '',
        status: entry ? entry.status : 'missing',
        confidence: entry?.confidence ?? 0,
        source: entry?.source || '',
        currentValue: String(current || '').slice(0, DEFAULT_LIMIT),
        differs: Boolean(entry?.value && current && String(current) !== String(entry.value))
      };
    })
  }));
}

// ------------------------------------------------------------------ diagnostics

const SENSITIVE_KEYS = new Set([
  'nid', 'birthReg', 'passport', 'phone', 'confirmPhone', 'email', 'spouseName'
]);

/** Keep letters, hide long digit runs: a support screenshot must not leak an NID. */
function maskDigits(value) {
  return String(value || '').replace(/\d{4,}/g, (run) => `${'•'.repeat(Math.max(0, run.length - 3))}${run.slice(-3)}`);
}

function maskValue(key, value) {
  const shown = String(value === null || value === undefined ? '' : value);
  if (!SENSITIVE_KEYS.has(key)) return shown;
  if (shown.length <= 3) return '•••';
  return `${'•'.repeat(Math.min(12, shown.length - 3))}${shown.slice(-3)}`;
}

/**
 * Everything a support call needs, in one object:
 *   files    → stage A/B (name, type, pages, per-page method and text)
 *   fields   → stage C/D (value, status, confidence, source, page)
 *   mapping  → stage E (form input + database column + whether both exist)
 *   counts   → how many were found / reviewed / missing
 *
 * Values are masked; the shape and the counts are exact.
 */
function buildDiagnostics({ cleaned = [], results = [], draft = {}, catalogue = null } = {}) {
  const files = results.map((result, index) => {
    const pages = Array.isArray(cleaned[index]?.pages) ? cleaned[index].pages : [];
    const texts = Array.isArray(result.pageTexts) ? result.pageTexts : [];
    return {
      filename: cleaned[index]?.filename || `document-${index + 1}`,
      mimeType: cleaned[index]?.mimeType || '',
      pages: pages.length || 1,
      documentType: result.documentType || 'other',
      textLength: result.textLength || 0,
      pageDetails: (pages.length ? pages : [{ page: 1, method: 'ocr', chars: result.textLength || 0 }]).map(
        (page, position) => ({
          page: page.page || position + 1,
          method: page.method || 'ocr',
          chars: page.chars || 0,
          ok: page.method !== 'failed',
          text: pages.length ? maskDigits(texts[position] || '').slice(0, 4000) : ''
        })
      )
    };
  });

  const fields = {};
  for (const [key, entry] of Object.entries(draft.fields || {})) {
    fields[key] = {
      value: maskValue(key, entry.value),
      status: entry.status || 'found',
      confidence: entry.confidence,
      source: entry.source || '',
      page: entry.page || null
    };
  }

  const mapping = [];
  const spec = catalogue || {};
  for (const key of Object.keys(draft.fields || {})) {
    const column = spec[key]?.column || null;
    mapping.push({
      key,
      input: key,
      column,
      status: column ? 'mapped' : 'no_column',
      reason: column ? '' : 'profile_upload_data-তে এই ফিল্ডের কলাম ম্যাপ করা নেই'
    });
  }

  const statuses = Object.values(draft.fields || {}).map((entry) => entry.status || 'found');
  const counts = {
    total: statuses.length,
    found: statuses.filter((status) => status === 'found').length,
    review: statuses.filter((status) => status === 'review').length,
    conflict: statuses.filter((status) => status === 'conflict').length,
    missing: catalogue
      ? Object.keys(catalogue).filter((key) => !(key in (draft.fields || {}))).length
      : 0
  };

  return { files, fields, mapping, counts, parserVersion: draft.parserVersion || '', masked: true };
}

module.exports = {
  toAsciiDigits,
  FIELD_GROUPS,
  FIELD_LABELS,
  FIELD_LIMITS,
  ALL_FIELDS,
  COLUMN_MAP,
  sanitizeApproved,
  sanitizeDraft,
  mergeApprovedProfile,
  buildReviewView,
  buildDiagnostics,
  maskDigits
};
