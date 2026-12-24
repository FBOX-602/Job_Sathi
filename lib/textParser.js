'use strict';

/**
 * Rule-based extraction of profile fields from Bangla/English document text.
 *
 * This is the JavaScript twin of `services/doc-converter/app/parser.py` (+
 * normalizer.py). It exists so the scanner can work **without any server**:
 * the browser runs OCR (tesseract.js, `ben+eng`) and posts the text here, and
 * this module turns the text into profile-form values.
 *
 * Deliberately rule-based: label dictionaries, regular expressions, document
 * type detection. No AI, no cloud service, no network.
 *
 * Field names match the inputs in `public/profile.html`, so approval can be
 * merged into `profiles.application_data` without a translation table.
 * Every field carries a status: found | review | conflict.
 */

const PARSER_VERSION = '2026-12-26.1';

const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
const EN_DIGITS = '0123456789';

const MONTHS = {
  jan: 1, january: 1, জানুয়ারি: 1, জানুয়ারি: 1,
  feb: 2, february: 2, ফেব্রুয়ারি: 2, ফেব্রুয়ারি: 2,
  mar: 3, march: 3, মার্চ: 3,
  apr: 4, april: 4, এপ্রিল: 4,
  may: 5, মে: 5,
  jun: 6, june: 6, জুন: 6,
  jul: 7, july: 7, জুলাই: 7,
  aug: 8, august: 8, আগস্ট: 8,
  sep: 9, sept: 9, september: 9, সেপ্টেম্বর: 9,
  oct: 10, october: 10, অক্টোবর: 10,
  nov: 11, november: 11, নভেম্বর: 11,
  dec: 12, december: 12, ডিসেম্বর: 12
};

const BOARDS = [
  ['dhaka', 'Dhaka'], ['ঢাকা', 'Dhaka'],
  ['chittagong', 'Chattogram'], ['chattogram', 'Chattogram'], ['চট্টগ্রাম', 'Chattogram'],
  ['rajshahi', 'Rajshahi'], ['রাজশাহী', 'Rajshahi'],
  ['khulna', 'Khulna'], ['খুলনা', 'Khulna'],
  ['barishal', 'Barishal'], ['barisal', 'Barishal'], ['বরিশাল', 'Barishal'],
  ['sylhet', 'Sylhet'], ['সিলেট', 'Sylhet'],
  ['rangpur', 'Rangpur'], ['রংপুর', 'Rangpur'],
  ['mymensingh', 'Mymensingh'], ['ময়মনসিংহ', 'Mymensingh'],
  ['madrasah', 'Madrasah'], ['মাদ্রাসা', 'Madrasah'],
  ['technical', 'Technical'], ['টেকনিক্যাল', 'Technical'],
  ['dibs', 'DIBS (Technical)']
];

const GENDERS = [
  ['female', 'Female'], ['মহিলা', 'Female'], ['নারী', 'Female'], ['মেয়ে', 'Female'],
  ['male', 'Male'], ['পুরুষ', 'Male'], ['ছেলে', 'Male'],
  ['other', 'Other'], ['অন্যান্য', 'Other']
];

const EXAM_KEYWORDS = {
  ssc: ['secondary school certificate', 'ssc', 'মাধ্যমিক সার্টিফিকেট', 'মাধ্যমিক', 'দাখিল', 'dakhil'],
  hsc: ['higher secondary certificate', 'hsc', 'উচ্চ মাধ্যমিক', 'উচ্চমাধ্যমিক', 'আলিম', 'alim'],
  graduate: [
    'bachelor', 'honours', 'honors', 'স্নাতক', 'degree pass', 'ডিগ্রি',
    'b.sc', 'bsc', 'b.a', 'bba', 'bss'
  ],
  masters: ['master', 'masters', 'স্নাতকোত্তর', 'm.a', 'm.sc', 'msc', 'mba', 'এমএ', 'এমএসসি']
};

const TYPE_HINTS = {
  nid: ['national id', 'nid', 'জাতীয় পরিচয়পত্র', 'এনআইডি', 'smart card', 'identity card'],
  birth_certificate: ['birth registration', 'জন্ম নিবন্ধন', 'birth certificate', 'জন্মনিবন্ধন'],
  passport: ['passport', 'পাসপোর্ট'],
  cv: ['curriculum vitae', 'resume', 'সিভি', 'জীবনবৃত্তান্ত'],
  experience: ['experience certificate', 'অভিজ্ঞতা সনদ', 'work experience']
};

// Most specific label first, so "Father's Name" never matches "Name".
const LABELS = {
  fatherNameBn: ['পিতার নাম', 'পিতা'],
  fatherName: ["father's name", 'fathers name', 'father name', 'father'],
  motherNameBn: ['মাতার নাম', 'মাতা'],
  motherName: ["mother's name", 'mothers name', 'mother name', 'mother'],
  spouseName: ["spouse's name", 'spouse name', 'স্বামীর নাম', 'স্ত্রীর নাম'],
  nameBn: ['নাম (বাংলা)', 'বাংলায় নাম', 'নাম'],
  name: ['name in english', "applicant's name", 'applicant name', 'full name', 'name'],
  nid: ['national id no', 'nid no', 'nid number', 'জাতীয় পরিচয়পত্র নং', 'এনআইডি নং', 'nid', 'জাতীয় পরিচয়পত্র'],
  birthReg: ['birth registration no', 'birth reg', 'জন্ম নিবন্ধন নং', 'জন্ম নিবন্ধন'],
  passport: ['passport no', 'passport number', 'পাসপোর্ট নং', 'পাসপোর্ট'],
  phone: ['mobile no', 'mobile number', 'contact no', 'phone', 'মোবাইল নং', 'মোবাইল', 'ফোন'],
  email: ['e-mail', 'email', 'ই-মেইল', 'ইমেইল'],
  dob: ['date of birth', 'birth date', 'জন্ম তারিখ', 'জন্মতারিখ', 'dob'],
  gender: ['gender', 'sex', 'লিঙ্গ'],
  sscRoll: ['ssc roll', 'roll no', 'রোল নং', 'রোল নম্বর', 'রোল'],
  sscBoard: ['board', 'বোর্ড'],
  sscGroup: ['group', 'বিভাগ', 'গ্রুপ'],
  sscResultOnly: ['gpa', 'cgpa', 'result', 'জিপিএ', 'ফলাফল', 'ফল'],
  sscYear: ['passing year', 'year of passing', 'pass year', 'পাসের সাল', 'পাশের সাল'],
  gradUniversity: ['university', 'বিশ্ববিদ্যালয়'],
  gradResult: ['cgpa', 'gpa', 'জিপিএ'],
  gradSubject: ['subject', 'বিষয়', 'বিভাগ'],
  gradYear: ['year of passing', 'passing year', 'পাসের সাল'],
  gradExam: ['degree', 'bachelor', 'ডিগ্রি', 'স্নাতক'],
  expDesignation: ['designation', 'পদবী'],
  expOrganization: ['organization', 'organisation', 'company', 'প্রতিষ্ঠান']
};

const INSTITUTION_LABELS = ['institute', 'school', 'college', 'institution', 'প্রতিষ্ঠানের নাম', 'বিদ্যালয়', 'কলেজ'];
const NAME_BLOCKERS = [
  'father', 'mother', 'spouse', 'husband', 'wife',
  'পিতা', 'মাতা', 'স্বামী', 'স্ত্রী', 'institute', 'school', 'college'
];

const DATE_RE = /(\d{1,2}[-/.]\d{1,2}[-/.]\d{4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}\s+[A-Za-z\u0980-\u09FF]+\s*,?\s*\d{4})/;
const NID_RE = /\b(\d{17}|\d{13}|\d{10})\b/;
const PHONE_RE = /(?:\+?88)?0?1[3-9]\d{8}/;
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/;

// ---------------------------------------------------------------- normalisers

function bnToEn(value) {
  return String(value ?? '').replace(/[০-৯]/g, (digit) => EN_DIGITS[BN_DIGITS.indexOf(digit)]);
}

function clean(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .normalize('NFKC')
    .replace(/[\u200b-\u200f\u202a-\u202e]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s:;,.।|\-–—_/\\]+|[\s:;,.।|\-–—_/\\]+$/g, '');
}

function cleanName(value) {
  return clean(value)
    .replace(/^(name|নাম|full name|পূর্ণ নাম)\s*[:\-]?\s*/i, '')
    .slice(0, 120);
}

function iso(year, month, day) {
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (year < 1900 || year > 2100) return null;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day > lengths[month - 1]) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function monthOf(word) {
  const key = String(word || '').toLowerCase();
  return MONTHS[key.slice(0, 12)] || MONTHS[key.slice(0, 3)] || null;
}

function normalizeDate(value) {
  const text = bnToEn(clean(value));
  if (!text) return null;

  let match = text.match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (match) return iso(Number(match[1]), Number(match[2]), Number(match[3]));

  match = text.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/);
  if (match) return iso(Number(match[3]), Number(match[2]), Number(match[1]));

  match = text.match(/\b(\d{1,2})\s+([A-Za-z\u0980-\u09FF]+)\s*,?\s*(\d{4})\b/);
  if (match) {
    const month = monthOf(match[2]);
    if (month) return iso(Number(match[3]), month, Number(match[1]));
  }

  match = text.match(/\b([A-Za-z\u0980-\u09FF]+)\s+(\d{1,2})\s*,?\s*(\d{4})\b/);
  if (match) {
    const month = monthOf(match[1]);
    if (month) return iso(Number(match[3]), month, Number(match[2]));
  }

  return null;
}

function normalizeYear(value) {
  const text = bnToEn(clean(value));
  const years = text.match(/\b(19\d{2}|20\d{2})\b/g);
  return years ? years[years.length - 1] : null;
}

function normalizeGpa(value) {
  let text = bnToEn(clean(value));
  text = text.replace(/\b(gpa|cgpa|জিপিএ|সিজিপিএ)\b/gi, ' ');
  const match = text.match(/\b(\d{1,2}(?:\.\d{1,2})?)\s*(?:\/|out of)?\s*(?:5|4(?:\.00)?)?\b/);
  if (!match) return null;
  const number = Number(match[1]);
  if (!Number.isFinite(number) || number <= 0 || number > 5) return null;
  return number.toFixed(2);
}

function normalizeBoard(value) {
  const text = clean(value).toLowerCase();
  for (const [needle, canonical] of BOARDS) {
    if (text.includes(needle)) return canonical;
  }
  return clean(value).slice(0, 60);
}

function normalizeGender(value) {
  const text = clean(value).toLowerCase();
  for (const [needle, canonical] of GENDERS) {
    if (text.includes(needle)) return canonical;
  }
  return '';
}

function normalizeMobile(value) {
  const text = bnToEn(clean(value).replace(/[^\d০-৯+]/g, ''));
  const match = text.match(/(?:\+?88)?0?1[3-9]\d{8}/);
  return match ? `0${match[0].slice(-10)}` : '';
}

function normalizeNid(value) {
  const digits = bnToEn(clean(value).replace(/[^0-9০-৯]/g, ''));
  return [10, 13, 17].includes(digits.length) ? digits : '';
}

function normalizeEmail(value) {
  const match = clean(value).match(EMAIL_RE);
  return match ? match[0].toLowerCase() : '';
}

function groupOf(text) {
  const low = clean(text).toLowerCase();
  if (/science|বিজ্ঞান/.test(low)) return 'Science';
  if (/humanities|arts|মানবিক/.test(low)) return 'Humanities';
  if (/business|commerce|ব্যবসায়|ব্যবসায়/.test(low)) return 'Business Studies';
  return '';
}

// ------------------------------------------------------------------- parsing

function lines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((part) => clean(part))
    .filter(Boolean);
}

function field(value, status, confidence, source) {
  return { value, status, confidence: Math.round(confidence * 100) / 100, source };
}

/** First `<label> : <value>` hit, preferring the most specific label. */
function labelValue(allLines, labels, { blockers = [], maxLen = 120 } = {}) {
  for (const label of labels) {
    for (const line of allLines) {
      const low = line.toLowerCase();
      const index = low.indexOf(label.toLowerCase());
      if (index === -1) continue;
      if (blockers.some((block) => low.includes(block))) continue;
      const rest = line.slice(index + label.length);
      if (!/^\s*[:\-–—|.]?\s*\S/.test(rest)) continue;
      const value = clean(rest.replace(/^[\s:\t:\-–—|.]+/, ''));
      if (value && value.length <= maxLen) return { value, label };
    }
  }
  return { value: '', label: '' };
}

function detectDocumentType(text) {
  const low = clean(text).toLowerCase();
  if (!low) return 'other';
  for (const [docType, hints] of Object.entries(TYPE_HINTS)) {
    if (hints.some((hint) => low.includes(hint))) {
      if (docType === 'cv' && !['curriculum vitae', 'resume', 'সিভি'].some((h) => low.includes(h))) continue;
      return docType;
    }
  }
  for (const level of ['masters', 'graduate', 'hsc', 'ssc']) {
    if (EXAM_KEYWORDS[level].some((keyword) => low.includes(keyword))) return 'certificate';
  }
  return 'other';
}

function detectExamLevel(text) {
  const low = clean(text).toLowerCase();
  for (const level of ['masters', 'graduate', 'hsc', 'ssc']) {
    if (EXAM_KEYWORDS[level].some((keyword) => low.includes(keyword))) return level;
  }
  return '';
}

/** Extract fields from a single document's text. */
function parseDocument(text, filename = '') {
  const all = lines(text);
  const flat = clean(all.join(' '));
  const docType = detectDocumentType(text);
  const level = detectExamLevel(text);
  const fields = {};
  const warnings = [];

  // ------------------------------------------------------------- personal
  let hit = labelValue(all, LABELS.name, { blockers: NAME_BLOCKERS, maxLen: 80 });
  if (hit.value) fields.name = field(cleanName(hit.value), 'found', 0.95, hit.label);

  hit = labelValue(all, LABELS.nameBn, { blockers: NAME_BLOCKERS, maxLen: 80 });
  if (hit.value) fields.nameBn = field(cleanName(hit.value), 'found', 0.9, hit.label);

  hit = labelValue(all, LABELS.fatherName, { maxLen: 80 });
  if (hit.value) fields.fatherName = field(cleanName(hit.value), 'found', 0.95, hit.label);

  hit = labelValue(all, LABELS.fatherNameBn, { maxLen: 80 });
  if (hit.value) fields.fatherNameBn = field(cleanName(hit.value), 'found', 0.9, hit.label);

  hit = labelValue(all, LABELS.motherName, { maxLen: 80 });
  if (hit.value) fields.motherName = field(cleanName(hit.value), 'found', 0.95, hit.label);

  hit = labelValue(all, LABELS.motherNameBn, { maxLen: 80 });
  if (hit.value) fields.motherNameBn = field(cleanName(hit.value), 'found', 0.9, hit.label);

  // Bangladeshi documents print one name in one script. If the name was found
  // in Bangla only, keep it in the Bangla field; a Latin-script name fills the
  // English field even when the label was the Bangla one ("পিতা: Md. Karim").
  for (const [bnKey, enKey] of [
    ['nameBn', 'name'],
    ['fatherNameBn', 'fatherName'],
    ['motherNameBn', 'motherName']
  ]) {
    if (fields[bnKey] && !fields[enKey] && !/[\u0980-\u09FF]/.test(fields[bnKey].value)) {
      fields[enKey] = { ...fields[bnKey], confidence: Math.min(fields[bnKey].confidence, 0.85) };
      delete fields[bnKey];
    }
  }

  // ---------------------------------------------------------------- dates
  let dob = null;
  let dobSource = '';
  hit = labelValue(all, LABELS.dob, { maxLen: 40 });
  if (hit.value) {
    dob = normalizeDate(hit.value);
    dobSource = hit.label;
  }
  if (!dob && ['nid', 'birth_certificate'].includes(docType)) {
    for (const line of all) {
      const candidate = normalizeDate(line);
      if (candidate) {
        dob = candidate;
        dobSource = 'document date';
        break;
      }
    }
  }
  if (!dob && docType === 'nid') {
    const match = flat.match(DATE_RE);
    if (match) {
      const parsed = normalizeDate(match[1]);
      if (parsed && Number(parsed.slice(0, 4)) >= 1940 && Number(parsed.slice(0, 4)) <= 2012) {
        dob = parsed;
        dobSource = 'nid date';
      }
    }
  }
  if (dob) {
    const reviewed = dobSource === 'nid date';
    fields.dob = field(dob, reviewed ? 'review' : 'found', reviewed ? 0.65 : 0.9, dobSource);
  }

  // ----------------------------------------------------------- identifiers
  hit = labelValue(all, LABELS.nid, { maxLen: 40 });
  let nidValue = hit.value ? normalizeNid(hit.value) : '';
  let nidSource = hit.label;
  if (!nidValue) {
    for (const line of all) {
      if (/(nid|national id|জাতীয় পরিচয়পত্র|এনআইডি)/i.test(line)) {
        const match = bnToEn(line).match(NID_RE);
        if (match) {
          nidValue = match[1];
          nidSource = 'nid pattern';
          break;
        }
      }
    }
  }
  if (nidValue) fields.nid = field(nidValue, 'found', 0.9, nidSource);
  else if (hit.value) {
    warnings.push('NID নম্বরটি ১০, ১৩ বা ১৭ সংখ্যার মনে হচ্ছে না — হাতে মিলিয়ে নিন।');
  }

  hit = labelValue(all, LABELS.birthReg, { maxLen: 40 });
  const birthReg = hit.value ? normalizeNid(hit.value) : '';
  if (birthReg && birthReg.length === 17) fields.birthReg = field(birthReg, 'found', 0.9, hit.label);

  hit = labelValue(all, LABELS.passport, { maxLen: 30 });
  const passport = hit.value ? hit.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(-9) : '';
  if (passport && passport.length >= 6) fields.passport = field(passport, 'review', 0.7, hit.label);

  hit = labelValue(all, LABELS.phone, { maxLen: 40 });
  const phonePattern = bnToEn(flat).match(PHONE_RE);
  const phone = normalizeMobile(hit.value) || (phonePattern ? normalizeMobile(phonePattern[0]) : '');
  if (phone) {
    fields.phone = field(phone, hit.label ? 'found' : 'review', hit.label ? 0.9 : 0.6, hit.label || 'phone pattern');
  }

  hit = labelValue(all, LABELS.email, { maxLen: 80 });
  const email = normalizeEmail(hit.value) || normalizeEmail(flat);
  if (email) {
    fields.email = field(email, hit.label ? 'found' : 'review', hit.label ? 0.9 : 0.6, hit.label || 'email pattern');
  }

  hit = labelValue(all, LABELS.gender, { maxLen: 20 });
  const gender = hit.value ? normalizeGender(hit.value) : '';
  if (gender) fields.gender = field(gender, 'found', 0.9, hit.label);

  // ------------------------------------------------------------ education
  const institution = labelValue(all, INSTITUTION_LABELS, { maxLen: 140 }).value;
  hit = labelValue(all, LABELS.sscBoard, { maxLen: 40 });
  const boardLabeled = hit.value ? normalizeBoard(hit.value) : '';
  // Only trust a bare board name when the text really talks about a board,
  // otherwise an NID would "find" a board in an unrelated line of text.
  const board = boardLabeled || (/board|বোর্ড/i.test(flat) ? normalizeBoard(flat) : '');
  hit = labelValue(all, LABELS.sscResultOnly, { maxLen: 30 });
  const gpa = hit.value ? normalizeGpa(hit.value) : '';
  const gpaSource = hit.label;
  hit = labelValue(all, LABELS.sscYear, { maxLen: 40 });
  const year = hit.value ? normalizeYear(hit.value) : '';
  const yearSource = hit.label;
  hit = labelValue(all, LABELS.sscRoll, { maxLen: 30 });
  const roll = hit.value ? bnToEn(hit.value).replace(/\D/g, '').slice(0, 10) : '';
  const rollSource = hit.label;
  hit = labelValue(all, LABELS.sscGroup, { maxLen: 40 });
  const group = hit.value ? groupOf(hit.value) : groupOf(flat);
  const groupSource = hit.label;
  const boardSource = boardLabeled ? hit.label : '';

  const examMap = { ssc: 'SSC', hsc: 'HSC', graduate: 'Graduation', masters: 'Masters' };
  const prefix = { ssc: 'ssc', hsc: 'hsc', graduate: 'grad', masters: 'masters' }[level] || 'ssc';

  if (level && examMap[level]) {
    fields[`${prefix}Exam`] = field(examMap[level], 'review', 0.7, 'document type');
  }
  if (board) {
    const key = ['ssc', 'hsc'].includes(prefix) ? `${prefix}Board` : 'gradUniversity';
    fields[key] = field(board, boardSource ? 'found' : 'review', boardSource ? 0.85 : 0.55, boardSource || 'board name');
  }
  if (gpa) {
    const key = ['grad', 'masters'].includes(prefix) ? 'gradResult' : `${prefix}ResultOnly`;
    fields[key] = field(gpa, gpaSource ? 'found' : 'review', gpaSource ? 0.9 : 0.6, gpaSource || 'gpa pattern');
  }
  if (year) {
    const key = ['grad', 'masters'].includes(prefix) ? 'gradYear' : `${prefix}Year`;
    fields[key] = field(year, yearSource ? 'found' : 'review', yearSource ? 0.85 : 0.55, yearSource || 'year pattern');
  }
  if (roll && ['ssc', 'hsc'].includes(prefix)) {
    fields[`${prefix}Roll`] = field(roll, rollSource ? 'found' : 'review', rollSource ? 0.85 : 0.55, rollSource || 'roll pattern');
  }
  if (group && ['ssc', 'hsc'].includes(prefix)) {
    fields[`${prefix}Group`] = field(group, groupSource ? 'found' : 'review', groupSource ? 0.8 : 0.5, groupSource || 'group keyword');
  }
  if (institution) {
    if (['grad', 'masters'].includes(prefix)) {
      if (!fields.gradUniversity) fields.gradUniversity = field(institution, 'review', 0.6, 'institution label');
    } else if (!['nid', 'birth_certificate'].includes(docType)) {
      fields.institutionNote = field(institution, 'review', 0.6, 'institution label');
    }
  }

  // ------------------------------------------------------------- CV bits
  if (['cv', 'experience'].includes(docType)) {
    hit = labelValue(all, LABELS.expDesignation, { maxLen: 80 });
    if (hit.value) fields.expDesignation = field(hit.value, 'found', 0.85, hit.label);
    hit = labelValue(all, LABELS.expOrganization, { maxLen: 120 });
    if (hit.value) fields.expOrganization = field(hit.value, 'found', 0.8, hit.label);
  }

  // ------------------------------------------------------------ warnings
  if (Object.keys(fields).length === 0 && warnings.length === 0) {
    warnings.push('এই ডকুমেন্ট থেকে কোনো তথ্য পাওয়া যায়নি — ছবি পরিষ্কার কিনা দেখুন।');
  }

  return {
    documentType: docType,
    examLevel: level,
    fields,
    warnings,
    parserVersion: PARSER_VERSION,
    textLength: flat.length,
    filename
  };
}

/** Combine per-document fields, marking disagreeing values as conflicts. */
function mergeDocuments(results, filenames = []) {
  const merged = {};
  const conflicts = {};

  results.forEach((result, index) => {
    const sourceName = filenames[index] || result.filename || `document-${index + 1}`;
    for (const [key, entry] of Object.entries(result.fields || {})) {
      const value = String(entry.value || '').trim();
      if (!value) continue;
      const current = merged[key];
      if (!current) {
        merged[key] = { ...entry, source: sourceName };
        continue;
      }
      if (String(current.value).trim() === value) {
        current.confidence = Math.min(0.99, Number(current.confidence || 0.6) + 0.05);
        continue;
      }
      const seen = (conflicts[key] = conflicts[key] || [{ value: String(current.value), source: String(current.source) }]);
      seen.push({ value, source: sourceName });
      if (current.status !== 'conflict') {
        merged[key] = { ...current, status: 'conflict', confidence: 0.4, source: `${current.source} / ${sourceName}` };
      }
    }
  });

  const warnings = [...new Set(results.flatMap((result) => result.warnings || []))];

  return {
    fields: merged,
    conflicts,
    warnings,
    documentTypes: results.map((result) => result.documentType),
    parserVersion: PARSER_VERSION
  };
}

module.exports = {
  PARSER_VERSION,
  bnToEn,
  clean,
  cleanName,
  normalizeDate,
  normalizeYear,
  normalizeGpa,
  normalizeBoard,
  normalizeGender,
  normalizeMobile,
  normalizeNid,
  normalizeEmail,
  groupOf,
  detectDocumentType,
  detectExamLevel,
  parseDocument,
  mergeDocuments
};
