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
  experience: ['experience certificate', 'অভিজ্ঞতা সনদ', 'work experience certificate'],
  cv: ['curriculum vitae', 'resume', 'সিভি', 'জীবনবৃত্তান্ত']
};

/**
 * Certificates, marksheets and transcripts all print an exam name, so the
 * level (ssc/hsc/graduation/masters) and the paper kind are detected
 * separately and combined — never guessed from one keyword.
 */
const MARKSHEET_WORDS = [
  'marksheet', 'mark sheet', 'marks statement', 'grade sheet', 'transcript of marks',
  'একাডেমিক ট্রান্সক্রিপ্ট', 'মার্কশিট', 'নম্বরপত্র', 'প্রাপ্ত নম্বর'
];
const CERTIFICATE_WORDS = [
  'certificate', 'সনদ', 'সনদপত্র', 'প্রমাণপত্র'
];
const TRANSCRIPT_WORDS = [
  'transcript', 'ট্রান্সক্রিপ্ট', 'academic transcript', 'consolidated result'
];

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
  phone: [
    'mobile no', 'mobile number', 'mobile', 'cell no', 'cell phone',
    'contact no', 'contact number', 'phone no', 'phone', 'মোবাইল নং', 'মোবাইল নাম্বার',
    'মোবাইল', 'ফোন নং', 'ফোন', 'মুঠোফোন'
  ],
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
  expOrganization: ['organization', 'organisation', 'company', 'প্রতিষ্ঠান'],

  // --- profile_upload_data columns the older parser never looked for ---------
  nationality: ['nationality', 'জাতীয়তা'],
  religion: ['religion', 'ধর্ম'],
  maritalStatus: ['marital status', 'বৈবাহিক অবস্থা', 'বৈবাহিক স্ট্যাটাস', 'বৈবাহিক'],
  bloodGroup: ['blood group', 'blood grp', 'রক্তের গ্রুপ', 'রক্তগ্রুপ'],
  occupation: ['occupation', 'profession', 'পেশা'],
  deptStatus: ['departmental status', 'cadre', 'ক্যাডার', 'বিভাগীয় অবস্থা'],
  confirmPhone: [
    'alternative mobile', 'alternate mobile', 'second mobile', 'alt mobile',
    'বিকল্প মোবাইল', 'দ্বিতীয় মোবাইল', 'বিকল্প ফোন'
  ],
  presentAddress: ['present address', 'বর্তমান ঠিকানা'],
  permanentAddress: ['permanent address', 'স্থায়ী ঠিকানা'],
  addressCareOf: ['care of', 'c/o', 'যত্নে'],
  addressVillage: ['village', 'গ্রাম'],
  addressUpazila: ['upazila', 'upazilla', 'thana', 'থানা', 'উপজেলা'],
  addressPostOffice: ['post office', 'ডাকঘর', 'পোস্ট অফিস'],
  addressPostCode: ['post code', 'postcode', 'পোস্ট কোড'],
  addressDistrict: ['district', 'জেলা'],
  expEmployedOn: ['employed on', 'employment type', 'চাকরির ধরন'],
  expAddress: ['office address', 'অফিসের ঠিকানা', 'ঠিকানা'],
  expFrom: ['from date', 'from', 'শুরুর তারিখ', 'হইতে'],
  expTo: ['to date', 'to', 'শেষ তারিখ', 'পর্যন্ত'],
  expDescription: ['job description', 'responsibilities', 'কাজের বিবরণ', 'দায়িত্ব'],
  computerSkill: ['computer skills', 'computer skill', 'কম্পিউটার দক্ষতা', 'কম্পিউটার জ্ঞান']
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
  const raw = bnToEn(clean(value));
  const grouped = compactDigits(raw.replace(/[^\d\s+\-]/g, ' '));
  const text = (grouped.match(/(?:\+?88)?0?1[3-9]\d{8}/) || [])[0] ||
    (compactDigits(raw).match(/(?:\+?88)?0?1[3-9]\d{8}/) || [])[0] || '';
  return text ? `0${text.slice(-10)}` : '';
}

function normalizeNid(value) {
  const raw = bnToEn(clean(value));
  let digits = raw.replace(/[^0-9০-৯]/g, '');
  if (![10, 13, 17].includes(digits.length)) digits = compactDigits(raw).replace(/[^0-9]/g, '');
  if (![10, 13, 17].includes(digits.length)) digits = digitsFromNoisy(raw);
  return [10, 13, 17].includes(digits.length) ? digits : '';
}

function normalizeEmail(value) {
  const match = clean(value).match(EMAIL_RE);
  return match ? match[0].toLowerCase() : '';
}

/** Blood group on an NID is printed as "B+", "O positive", "এবি পজিটিভ"… */
function normalizeBloodGroup(value) {
  const text = bnToEn(clean(value)).toUpperCase();
  const match = text.match(/\b(AB|A|B|O)\b\s*(\+|-|POSITIVE|NEGATIVE|পজিটিভ|নেগেটিভ|পসিটিভ|নেগেটিভ)?/);
  if (!match) return '';
  const group = match[1];
  const sign = match[2] || '';
  if (!sign) return group;
  const positive = /\+|POSITIVE|পজিটিভ|পসিটিভ/.test(sign);
  return group + (positive ? '+' : '-');
}

/** Religion has to match the form's select options, not the OCR wording. */
function normalizeReligion(value) {
  const low = clean(value).toLowerCase();
  if (/islam|muslim|ইসলাম/.test(low)) return 'Islam';
  if (/hindu|হিন্দু|সনাতন/.test(low)) return 'Hinduism';
  if (/christ|খ্রিস্ট|খ্রীষ্ট/.test(low)) return 'Christianity';
  if (/buddh|বৌদ্ধ/.test(low)) return 'Buddhism';
  return clean(value).slice(0, 40);
}

/** Married / unmarried / divorced / widowed, in either script. */
function normalizeMarital(value) {
  const low = clean(value).toLowerCase();
  if (/unmarried|single|অবিবাহিত/.test(low)) return 'Single';
  if (/divorc|তালাক/.test(low)) return 'Divorced';
  if (/widow|বিধবা|বিপত্নীক/.test(low)) return 'Widowed';
  if (/married|বিবাহিত/.test(low)) return 'Married';
  return '';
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

// ------------------------------------------------------- matching primitives

/**
 * Letters only, lowercased: "Father's Name:" and "Fathers  name" become the
 * same string, so OCR punctuation, apostrophes and stray spaces stop deciding
 * whether a label is found.
 */
function squash(value) {
  return clean(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]/gu, '');
}

/** Only the letters, so a squashed index can be mapped back to the raw line. */
function letterPositions(line) {
  const positions = [];
  for (let i = 0; i < line.length; i += 1) {
    if (/[\p{L}\p{N}\p{M}]/u.test(line[i])) positions.push(i);
  }
  return positions;
}

/**
 * Where the label ends in the raw line, or -1.
 *
 * Matching ignores spaces/punctuation (OCR noise) but insists on a word
 * boundary: "পিতা" must not match inside "পিতার", and "name" must not match
 * inside "father name".
 */
function labelEndIndex(line, label) {
  const target = squash(label);
  if (!target) return -1;
  const positions = letterPositions(line);
  const flat = positions.map((index) => line[index]).join('').toLowerCase();
  const at = flat.indexOf(target);
  if (at === -1) return -1;

  const beforeIndex = positions[at];
  const afterIndex = positions[at + target.length - 1];
  if (beforeIndex === undefined || afterIndex === undefined) return -1;
  const before = line[beforeIndex - 1];
  const after = line[afterIndex + 1];
  if (before && /[\p{L}\p{N}]/u.test(before)) return -1;
  if (after && /[\p{L}\p{N}]/u.test(after)) return -1;
  // Bangla vowel signs sit after their consonant: never cut a word in half.
  let cut = afterIndex + 1;
  while (cut < line.length && /\p{M}/u.test(line[cut])) cut += 1;
  return cut;
}

const LABEL_WORDS = (() => {
  const words = new Set();
  for (const list of Object.values(LABELS)) {
    for (const label of list) words.add(squash(label));
  }
  return words;
})();

/** True when the line is itself a label ("পিতার নাম", "Father's Name:") — not a value. */
function looksLikeLabel(line) {
  const text = squash(line);
  if (!text) return false;
  for (const word of LABEL_WORDS) {
    if (word && text.startsWith(word) && text.length <= word.length + 2) return true;
  }
  return false;
}

/** "01 7000000 00" → "0170000000": phones/NIDs are printed in groups. */
function compactDigits(value) {
  return String(value || '')
    .replace(/(\d)[\s\-_.·]+(?=\d)/g, '$1')
    .replace(/(\d)[\s\-_.·]+(?=\d)/g, '$1');
}

/** Common OCR confusions inside a numeric value: O→0, l/I→1, S→5, B→8. */
function digitsFromNoisy(value) {
  return bnToEn(String(value || ''))
    .replace(/[OoQ]/g, '0')
    .replace(/[lIìí]/g, '1')
    .replace(/[Ss]/g, '5')
    .replace(/[Bb]/g, '8')
    .replace(/[^0-9]/g, '');
}

function field(value, status, confidence, source) {
  return { value, status, confidence: Math.round(confidence * 100) / 100, source };
}

/** First `<label> : <value>` hit, preferring the most specific label. */
function labelValue(allLines, labels, { blockers = [], maxLen = 120 } = {}) {
  for (const label of labels) {
    for (let index = 0; index < allLines.length; index += 1) {
      const line = allLines[index];
      if (blockers.some((block) => line.toLowerCase().includes(block))) continue;
      const end = labelEndIndex(line, label);
      if (end === -1) continue;

      let value = clean(line.slice(end).replace(/^[\s:\t|.\-=–—]+/, ''));
      if (value.length > maxLen) continue;

      // Layout B/C: the label sits on its own line and the value is below it.
      if (!value || looksLikeLabel(value)) {
        value = '';
        for (let next = index + 1; next < allLines.length && next <= index + 2; next += 1) {
          const candidate = allLines[next];
          if (!candidate || looksLikeLabel(candidate)) break;
          if (/^\d{1,3}([./-]\d{1,3})*$/.test(candidate) === false && candidate.length > maxLen) break;
          value = candidate;
          break;
        }
      }

      if (value && value.length <= maxLen) return { value, label };
    }
  }
  return { value: '', label: '' };
}

const ADDRESS_STOP = [
  'ssc', 'hsc', 'education', 'শিক্ষা', 'name', 'নাম', 'date of birth', 'জন্ম তারিখ',
  'national id', 'nid', 'blood', 'রক্ত', 'father', 'পিতা', 'mother', 'মাতা', 'signature', 'স্বাক্ষর'
];

/**
 * The address of a Bangladeshi document is a block ("ঠিকানা: গ্রাম: … ডাকঘর: …
 * জেলা: …"), not one labelled line, so the heading line and the two lines after
 * it are read together.
 */
function addressSection(all, headings, { skip = [] } = {}) {
  const index = all.findIndex((line) => {
    const low = line.toLowerCase();
    if (!headings.some((h) => low.includes(h))) return false;
    return !skip.some((word) => low.includes(word));
  });
  if (index === -1) return '';
  const parts = [all[index]];
  for (let i = index + 1; i < all.length && parts.length < 4; i += 1) {
    const line = all[i];
    if (ADDRESS_STOP.some((stop) => line.toLowerCase().startsWith(stop))) break;
    parts.push(line);
  }
  return parts.join(' | ');
}

/** `<label>: <value>` inside an already isolated block. */
function blockValue(block, labels) {
  if (!block) return '';
  for (const label of labels) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // "জেলা" must not match inside "উপজেলা", and "to" must not match a word
    // ending in it, so the label needs a real boundary in front.
    const match = block.match(new RegExp('(?<![\\p{L}])' + escaped + '\\s*[:\\-–—]?\\s*([^|,;]{2,60})', 'iu'));
    if (!match) continue;
    const value = clean(match[1]);
    if (value && value.toLowerCase() !== label.toLowerCase()) return value.slice(0, 120);
  }
  return '';
}

function blockPostCode(block) {
  const match = bnToEn(block).match(/\b(\d{4})\b/);
  return match ? match[1] : '';
}

/**
 * Work experience entries. Each "Organization:" line starts an entry; the three
 * lines around it carry the designation, dates and address. A CV with three
 * jobs therefore produces three entries, not one.
 */
function collectExperiences(all) {
  const starts = [];
  all.forEach((line, index) => {
    const low = line.toLowerCase();
    if (LABELS.expOrganization.some((label) => low.startsWith(label))) starts.push(index);
  });

  const entries = [];
  starts.forEach((start, position) => {
    const end = position + 1 < starts.length ? starts[position + 1] : all.length;
    // One line above the "Organization" line may hold the designation
    // ("Designation: Officer" / "Organization: ABC Ltd"), nothing older.
    const head = all.slice(Math.max(0, start - 1), start);
    const block = all.slice(start, end);

    const organization = labelValue(block, LABELS.expOrganization, { maxLen: 140 }).value;
    if (!organization) return;

    const toRaw = labelValue(block, LABELS.expTo, { maxLen: 40 }).value;
    const entry = {
      organization: organization.slice(0, 140),
      designation: (
        labelValue([...head, ...block], LABELS.expDesignation, { maxLen: 120 }).value || ''
      ).slice(0, 120),
      address: labelValue(block, LABELS.expAddress, { maxLen: 160 }).value.slice(0, 160),
      employedOn: labelValue(block, LABELS.expEmployedOn, { maxLen: 40 }).value.slice(0, 40),
      from: normalizeDate(labelValue(block, LABELS.expFrom, { maxLen: 40 }).value) || '',
      to: normalizeDate(toRaw) || '',
      current: /present|current|ongoing|till date|চলমান/i.test(toRaw),
      description: labelValue(block, LABELS.expDescription, { maxLen: 240 }).value.slice(0, 240)
    };
    const duplicate = entries.some(
      (item) => item.organization === entry.organization && item.designation === entry.designation
    );
    if (!duplicate) entries.push(entry);
  });
  return entries.slice(0, 10);
}

function hasAny(low, words) {
  return words.some((word) => low.includes(word));
}

/** ssc / hsc / graduation / masters — the strongest exam name wins. */
function examLevelOf(low) {
  for (const level of ['masters', 'graduate', 'hsc', 'ssc']) {
    if (EXAM_KEYWORDS[level].some((keyword) => low.includes(keyword))) return level;
  }
  return '';
}

/**
 * One of the thirteen supported kinds, or 'other' when the text does not say.
 * A wrong guess would put a value in the wrong column, so an unclear document
 * stays 'other' and its fields are marked for review instead of applied.
 */
function detectDocumentType(text) {
  const low = clean(text).toLowerCase();
  if (!low) return 'other';

  for (const [docType, hints] of Object.entries(TYPE_HINTS)) {
    if (!hints.some((hint) => low.includes(hint))) continue;
    if (docType === 'cv' && !hasAny(low, ['curriculum vitae', 'resume', 'সিভি', 'জীবনবৃত্তান্ত'])) continue;
    return docType;
  }

  const level = examLevelOf(low);
  if (!level) return 'other';
  const transcript = hasAny(low, TRANSCRIPT_WORDS);
  const marksheet = hasAny(low, MARKSHEET_WORDS);
  const certificate = hasAny(low, CERTIFICATE_WORDS);

  if (level === 'ssc') {
    if (marksheet && !certificate) return 'ssc_marksheet';
    if (certificate) return 'ssc_certificate';
    return 'ssc_marksheet';
  }
  if (level === 'hsc') {
    if (marksheet && !certificate) return 'hsc_marksheet';
    if (certificate) return 'hsc_certificate';
    return 'hsc_marksheet';
  }
  if (level === 'graduate') {
    if (transcript) return 'graduation_transcript';
    if (certificate) return 'graduation_certificate';
    return 'graduation_certificate';
  }
  if (transcript) return 'masters_transcript';
  return 'masters_certificate';
}

function detectExamLevel(text) {
  return examLevelOf(clean(text).toLowerCase());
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
        const match = compactDigits(bnToEn(line)).match(NID_RE) || bnToEn(line).match(NID_RE);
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
  const phonePattern = compactDigits(bnToEn(flat)).match(PHONE_RE) || bnToEn(flat).match(PHONE_RE);
  let phone = normalizeMobile(hit.value) || (phonePattern ? normalizeMobile(phonePattern[0]) : '');
  // An NID or a roll number looks exactly like a mobile number: never let a
  // digit run we already claimed as an identifier become the phone.
  if (!hit.value && phone && nidValue && nidValue.includes(phone.slice(1))) phone = '';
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

  // --------------------------------------------------- extra profile details
  hit = labelValue(all, LABELS.nationality, { maxLen: 40 });
  if (hit.value) fields.nationality = field(clean(hit.value), 'found', 0.85, hit.label);

  hit = labelValue(all, LABELS.religion, { maxLen: 30 });
  const religion = hit.value ? normalizeReligion(hit.value) : '';
  if (religion) fields.religion = field(religion, 'found', 0.85, hit.label);

  hit = labelValue(all, LABELS.maritalStatus, { maxLen: 30 });
  const marital = hit.value ? normalizeMarital(hit.value) : '';
  if (marital) fields.maritalStatus = field(marital, 'found', 0.85, hit.label);

  hit = labelValue(all, LABELS.bloodGroup, { maxLen: 30 });
  const blood = hit.value ? normalizeBloodGroup(hit.value) : '';
  if (blood) fields.bloodGroup = field(blood, 'found', 0.9, hit.label);

  hit = labelValue(all, LABELS.occupation, { maxLen: 80 });
  if (hit.value) fields.occupation = field(clean(hit.value), 'found', 0.8, hit.label);

  hit = labelValue(all, LABELS.deptStatus, { maxLen: 60 });
  if (hit.value) fields.deptStatus = field(clean(hit.value), 'found', 0.75, hit.label);

  // The form calls this input `confirmPhone` ("মোবাইল নম্বর নিশ্চিত করুন / বিকল্প"),
  // so the parser must use the same key or the value is dropped by the form.
  hit = labelValue(all, LABELS.confirmPhone, { maxLen: 40 });
  const altPhone = hit.value ? normalizeMobile(hit.value) : '';
  if (altPhone) fields.confirmPhone = field(altPhone, 'found', 0.8, hit.label);

  // ------------------------------------------------------------- addresses
  // A NID / certificate prints one address block; treat it as the present
  // address unless the document explicitly separates permanent from present.
  const presentBlock = addressSection(all, LABELS.presentAddress);
  const permanentBlock = addressSection(all, LABELS.permanentAddress);
  const singleBlock =
    !presentBlock && !permanentBlock
      ? addressSection(all, ['ঠিকানা', 'address'], { skip: ['office', 'e-mail', 'email', 'অফিস'] })
      : '';
  const homeBlock = presentBlock || singleBlock;

  const addressFields = (block, prefix, districtKey) => {
    if (!block) return;
    const careOf = blockValue(block, LABELS.addressCareOf);
    const village = blockValue(block, LABELS.addressVillage);
    const upazila = blockValue(block, LABELS.addressUpazila);
    const postOffice = blockValue(block, LABELS.addressPostOffice);
    const postCode = blockPostCode(block);
    const district = blockValue(block, LABELS.addressDistrict);
    if (careOf) fields[`${prefix}CareOf`] = field(careOf, 'review', 0.7, 'address block');
    if (village) fields[`${prefix}Village`] = field(village, 'review', 0.7, 'address block');
    if (upazila) fields[`${prefix}Upazila`] = field(upazila, 'review', 0.75, 'address block');
    if (postOffice) fields[`${prefix}PostOffice`] = field(postOffice, 'review', 0.75, 'address block');
    if (postCode) fields[`${prefix}PostCode`] = field(postCode, 'review', 0.7, 'address block');
    if (district) fields[districtKey] = field(district, 'review', 0.75, 'address block');
  };

  addressFields(homeBlock, 'present', 'district');
  if (permanentBlock) addressFields(permanentBlock, 'perm', 'permDistrict');

  // ---------------------------------------------------------------- skills
  hit = labelValue(all, LABELS.computerSkill, { maxLen: 160 });
  if (hit.value) fields.computerSkill = field(hit.value, 'review', 0.7, hit.label);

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

  // ------------------------------------------------------------- experience
  const experiences = collectExperiences(all);
  if (experiences.length) {
    // The form has one experience block, so the newest entry fills it; every
    // entry is still written to profile_work_experiences on save.
    const first = experiences[0];
    if (first.organization) fields.expOrganization = field(first.organization, 'found', 0.85, 'experience block');
    if (first.designation) fields.expDesignation = field(first.designation, 'found', 0.85, 'experience block');
    if (first.address) fields.expAddress = field(first.address, 'review', 0.7, 'experience block');
    if (first.employedOn) fields.expEmployedOn = field(first.employedOn, 'review', 0.7, 'experience block');
    if (first.from) fields.expFrom = field(first.from, 'review', 0.75, 'experience block');
    if (first.to) fields.expTo = field(first.to, 'review', 0.75, 'experience block');
  } else if (['cv', 'experience'].includes(docType)) {
    hit = labelValue(all, LABELS.expDesignation, { maxLen: 80 });
    if (hit.value) fields.expDesignation = field(hit.value, 'found', 0.85, hit.label);
    hit = labelValue(all, LABELS.expOrganization, { maxLen: 120 });
    if (hit.value) fields.expOrganization = field(hit.value, 'found', 0.8, hit.label);
  }

  // ----------------------------------------------- modern CV / resume pass
  // Handles clean resumes that omit explicit "Name:" / "Skills:" colons:
  // top-of-page name, "City, Bangladesh | 01... | email", EDUCATION/SKILLS/EXPERIENCE sections.
  const looksLikeResume =
    docType === 'cv' ||
    /\b(PROFESSIONAL\s+SUMMARY|SUMMARY|CAREER\s+OBJECTIVE|EDUCATION|WORK\s+EXPERIENCE|TECHNICAL\s+SKILLS|SKILLS)\b/i.test(flat);

  if (looksLikeResume) {
    const rawLines = all.map((l) => clean(l)).filter((l) => l && !/^---+\s*PAGE\s*\d+\s*---+$/i.test(l));

    // 1. Name from top header (when no explicit Name: label was found)
    if (!fields.name && rawLines.length > 0) {
      for (const cand of rawLines.slice(0, 4)) {
        if (/@|linkedin|github|http|www\.|\d{6,}|resume|curriculum\s+vitae|summary|objective|education|experience|skills/i.test(cand)) continue;
        if (/[|•·,]/.test(cand) && cand.split(/\s+/).length > 5) continue;
        const words = cand.replace(/[^A-Za-z.\s'-]/g, '').trim().split(/\s+/).filter(Boolean);
        if (words.length >= 2 && words.length <= 5 && cand.length >= 4 && cand.length <= 60) {
          fields.name = field(words.join(' '), 'found', 0.85, 'resume header');
          break;
        }
      }
    }

    // 2. Location / District from contact line like "Dhaka, Bangladesh | 0158... | email"
    if (!fields.district) {
      const bdDistricts = [
        'Dhaka', 'Chattogram', 'Chittagong', 'Rajshahi', 'Khulna', 'Barishal', 'Barisal',
        'Sylhet', 'Rangpur', 'Mymensingh', 'Cumilla', 'Comilla', 'Gazipur', 'Narayanganj',
        'Tangail', 'Narsingdi', 'Bogura', 'Bogra', 'Dinajpur', 'Jashore', 'Jessore',
        'Noakhali', 'Feni', 'Brahmanbaria', 'Coxs Bazar', "Cox's Bazar", 'Faridpur', 'Pabna'
      ];
      const headerText = rawLines.slice(0, 8).join(' \n ');
      for (const d of bdDistricts) {
        if (new RegExp('\\b' + d.replace(/'/g, "'?") + '\\s*,\\s*Bangladesh', 'i').test(headerText)) {
          fields.district = field(d, 'found', 0.85, 'resume contact line');
          break;
        }
      }
    }

    // Helper to slice named sections from the resume
    const sectionHeaderRe = /^(?:PROFESSIONAL\s+EXPERIENCE|PROFESSIONAL\s+SUMMARY|SUMMARY|PROFILE|CAREER\s+OBJECTIVE|OBJECTIVE|EDUCATION|ACADEMIC(?:\s+QUALIFICATIONS?|\s+BACKGROUND)?|WORK\s+EXPERIENCE|EXPERIENCE|EMPLOYMENT(?:\s+HISTORY)?|PROJECTS?|TECHNICAL\s+SKILLS|CORE\s+SKILLS|SKILLS|CERTIFICATIONS?|TRAINING|LANGUAGES?|REFERENCES?|ACHIEVEMENTS?|AWARDS?|INTERESTS?|PERSONAL\s+(?:DETAILS|INFORMATION))\s*:?$/i;
    const getSection = (matchRe) => {
      const out = [];
      let active = false;
      for (const ln of rawLines) {
        const stripped = ln.replace(/^#+\s*/, '').trim();
        if (sectionHeaderRe.test(stripped)) {
          if (active) break;
          if (matchRe.test(stripped)) {
            active = true;
            continue;
          }
        }
        if (active) out.push(ln);
      }
      return out;
    };

    // 3. SKILLS section -> computerSkill
    if (!fields.computerSkill) {
      const skillLines = getSection(/^(?:TECHNICAL\s+SKILLS|CORE\s+SKILLS|SKILLS)\s*:?$/i);
      if (skillLines.length > 0) {
        const skillText = skillLines
          .filter((l) => !/^---+\s*PAGE\s*\d+\s*---+$/i.test(l))
          .map((l) => l.replace(/^[•\-*–]+\s*/, '').trim())
          .filter((l) => l && !/^Note:/i.test(l) && !/PAGE\s*\d+/i.test(l))
          .join(', ')
          .slice(0, 220);
        if (skillText.length >= 3) {
          fields.computerSkill = field(skillText, 'found', 0.85, 'skills section');
        }
      }
    }

    // 4. EDUCATION section -> separate SSC, HSC, Graduation, Masters
    const eduLines = getSection(/^(?:EDUCATION|ACADEMIC(?:\s+QUALIFICATIONS?|\s+BACKGROUND)?)\s*:?$/i);
    if (eduLines.length > 0) {
      const eduText = eduLines.join('\n');
      // Group consecutive lines into degree chunks starting at known degree keywords
      const buckets = { ssc: [], hsc: [], grad: [], masters: [] };
      let currentBucket = null;
      for (const ln of eduLines) {
        if (/\b(S\.?S\.?C\.?|SSC|Dakhil|Secondary\s+School(?:\s+Certificate)?)\b/i.test(ln)) {
          currentBucket = 'ssc';
        } else if (/\b(H\.?S\.?C\.?|HSC|Alim|Higher\s+Secondary(?:\s+Certificate)?|Diploma)\b/i.test(ln)) {
          currentBucket = 'hsc';
        } else if (/\b(B\.?Sc\.?|B\.?A\.?|BBA|B\.?S\.?S\.?|B\.?Com\.?|Honours?|Honors?|Bachelor|Graduation|Fazil)\b/i.test(ln)) {
          currentBucket = 'grad';
        } else if (/\b(M\.?Sc\.?|M\.?A\.?|MBA|M\.?S\.?S\.?|Masters?|Post\s*Grad)\b/i.test(ln) || (/\bKamil\b/i.test(ln) && !/madrash?a/i.test(ln))) {
          currentBucket = 'masters';
        }
        if (currentBucket) buckets[currentBucket].push(ln);
      }

      const pickYear = (txt) => {
        const yrs = [...bnToEn(txt).matchAll(/\b((?:19|20)\d{2})\b/g)].map((m) => m[1]);
        return yrs.length ? yrs[yrs.length - 1] : '';
      };
      const pickGpa = (txt) => {
        const s = bnToEn(txt);
        const m1 = s.match(/(?:CGPA|GPA)\s*[:\-]?\s*([1-5]\.\d{1,2})/i);
        if (m1) return m1[1];
        const m2 = s.match(/([1-5]\.\d{1,2})\s*\/\s*([45](?:\.00)?)/);
        if (m2) return m2[1] + '/' + m2[2];
        return '';
      };
      const pickBoard = (txt) => {
        const b = normalizeBoard(txt);
        return b && b.length <= 24 ? b : '';
      };

      if (buckets.ssc.length) {
        const st = buckets.ssc.join(' ');
        fields.sscExam = field('S.S.C', 'found', 0.85, 'education section');
        const brd = pickBoard(st);
        const yr = pickYear(st);
        const gpaV = pickGpa(st);
        const grp = groupOf(st);
        if (brd) fields.sscBoard = field(brd, 'found', 0.85, 'education section');
        if (yr) fields.sscYear = field(yr, 'found', 0.85, 'education section');
        if (gpaV) fields.sscResultOnly = field('GPA ' + gpaV, 'found', 0.85, 'education section');
        if (grp) fields.sscGroup = field(grp, 'found', 0.8, 'education section');
      }
      if (buckets.hsc.length) {
        const ht = buckets.hsc.join(' ');
        fields.hscExam = field('H.S.C', 'found', 0.85, 'education section');
        const brd = pickBoard(ht);
        const yr = pickYear(ht);
        const gpaV = pickGpa(ht);
        const grp = groupOf(ht);
        if (brd) fields.hscBoard = field(brd, 'found', 0.85, 'education section');
        if (yr) fields.hscYear = field(yr, 'found', 0.85, 'education section');
        if (gpaV) fields.hscResultOnly = field('GPA ' + gpaV, 'found', 0.85, 'education section');
        if (grp) fields.hscGroup = field(grp, 'found', 0.8, 'education section');
      }
      if (buckets.grad.length) {
        const gt = buckets.grad.join(' ');
        const degLine = buckets.grad[0] || '';
        const uniLine = buckets.grad.find((l) => /university|college|institute|madrash?a|বিশ্ববিদ্যালয়/i.test(l)) || '';
        let cleanDeg = degLine;
        let cleanUni = uniLine;
        if (degLine.includes('•')) {
          const parts = degLine.split('•').map((p) => p.trim()).filter(Boolean);
          cleanDeg = parts[0] || degLine;
          const uPart = parts.find((p) => /university|college|institute|madrash?a/i.test(p));
          if (uPart) cleanUni = uPart;
        }
        const subjMatch = cleanDeg.match(/\b(?:in|of)\s+([A-Za-z &.,()]+?)(?:\s*[,|•—-]|$)/i);
        fields.gradExam = field(cleanDeg.slice(0, 80), 'found', 0.85, 'education section');
        if (subjMatch && subjMatch[1]) fields.gradSubject = field(subjMatch[1].trim(), 'found', 0.85, 'education section');
        if (cleanUni) fields.gradUniversity = field(cleanUni.slice(0, 120), 'found', 0.85, 'education section');
        const yr = pickYear(gt);
        const gpaV = pickGpa(gt);
        if (yr) fields.gradYear = field(yr, 'found', 0.85, 'education section');
        if (gpaV) fields.gradResult = field('CGPA ' + gpaV, 'found', 0.85, 'education section');
      }
      if (buckets.masters.length) {
        const mt = buckets.masters.join(' ');
        const degLine = buckets.masters[0] || '';
        const uniLine = buckets.masters.find((l) => /university|college|institute|madrasah/i.test(l)) || '';
        fields.mastersExam = field(degLine.slice(0, 80), 'found', 0.85, 'education section');
        if (uniLine) fields.mastersUniversity = field(uniLine.slice(0, 120), 'found', 0.85, 'education section');
        const yr = pickYear(mt);
        const gpaV = pickGpa(mt);
        if (yr) fields.mastersYear = field(yr, 'found', 0.85, 'education section');
        if (gpaV) fields.mastersResult = field('CGPA ' + gpaV, 'found', 0.85, 'education section');
      }
      // Prevent polluted gradResult/gradYear if HSC was grabbed earlier in generic block
      if (!buckets.grad.length && eduText && /\b(S\.?S\.?C|H\.?S\.?C)\b/i.test(eduText)) {
        if (fields.gradResult && fields.gradResult.source !== 'education section') delete fields.gradResult;
        if (fields.gradYear && fields.gradYear.source !== 'education section') delete fields.gradYear;
      }
    }

    // 5. EXPERIENCE section -> expDesignation, expOrganization, expAddress & multiple experiences[]
    const expLines = getSection(/^(?:PROFESSIONAL\s+EXPERIENCE|WORK\s+EXPERIENCE|EXPERIENCE|EMPLOYMENT(?:\s+HISTORY)?)\s*:?$/i);
    if (expLines.length > 0) {
      const parsedJobs = [];
      for (let i = 0; i < expLines.length; i++) {
        const ln = expLines[i];
        const mRoleOrg = ln.match(/^([A-Za-z0-9 &/'.,()]+?)\s+[\u2014\u2013-]\s+([A-Za-z0-9 &/'.,()]+)$/);
        if (mRoleOrg && !/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/i.test(ln) && ln.length < 110) {
          const prev = expLines[i - 1] || '';
          const next = expLines[i + 1] || '';
          const hasDatePrev = /\b(?:19|20)\d{2}\b/.test(prev) && prev.length < 40;
          const dateStr = hasDatePrev ? prev : '';
          const addrStr = !next.startsWith('•') && next.length < 60 && !/\b(?:19|20)\d{2}\b/.test(next) ? next : '';
          let fromDate = '';
          let toDate = '';
          let current = false;
          if (dateStr) {
            const parts = dateStr.split(/\s*[–—-]\s*/);
            fromDate = normalizeDate(parts[0] || '') || '';
            if (/present|current/i.test(parts[1] || '')) {
              current = true;
            } else if (parts[1]) {
              toDate = normalizeDate(parts[1]) || '';
            }
          }
          parsedJobs.push({
            designation: mRoleOrg[1].trim(),
            organization: mRoleOrg[2].trim(),
            address: addrStr,
            from: fromDate,
            to: toDate,
            current
          });
        }
      }
      if (parsedJobs.length > 0) {
        const first = parsedJobs[0];
        if (!fields.expDesignation) fields.expDesignation = field(first.designation, 'found', 0.9, 'experience section');
        if (!fields.expOrganization) fields.expOrganization = field(first.organization, 'found', 0.9, 'experience section');
        if (!fields.expAddress && first.address) fields.expAddress = field(first.address, 'found', 0.85, 'experience section');
        if (experiences.length === 0) {
          for (const j of parsedJobs) experiences.push(j);
        }
      } else if (expLines.length >= 2 && !fields.expDesignation && !fields.expOrganization) {
        const roleLine = expLines[0].replace(/^[•\-*–]+\s*/, '').trim();
        const orgLine = expLines[1].replace(/^[•\-*–]+\s*/, '').trim();
        if (roleLine.length <= 100 && !/@|\d{4}/.test(roleLine)) {
          fields.expDesignation = field(roleLine, 'found', 0.8, 'experience section');
        }
        if (orgLine.length <= 120 && !/@/.test(orgLine)) {
          fields.expOrganization = field(orgLine, 'found', 0.8, 'experience section');
        }
      }
    }
  }

  // ------------------------------------------------------------ warnings
  if (Object.keys(fields).length === 0 && warnings.length === 0) {
    warnings.push('এই ডকুমেন্ট থেকে কোনো তথ্য পাওয়া যায়নি — ছবি পরিষ্কার কিনা দেখুন।');
  }

  return {
    documentType: docType,
    examLevel: level,
    fields,
    experiences,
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

  // Work experiences are a list, not a value: union them, newest-document last,
  // and never let one document's "Designation" erase another's job.
  const experiences = [];
  results.forEach((result, index) => {
    const sourceName = filenames[index] || result.filename || `document-${index + 1}`;
    for (const entry of result.experiences || []) {
      const exists = experiences.some(
        (item) => item.organization === entry.organization && item.designation === entry.designation
      );
      if (!exists) experiences.push({ ...entry, source: sourceName });
    }
  });

  return {
    fields: merged,
    conflicts,
    experiences: experiences.slice(0, 10),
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
