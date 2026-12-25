'use strict';

/**
 * The JavaScript twin of services/doc-converter/app/parser.py.
 * Same fixtures as the pytest suite, so browser OCR and the Python service
 * produce the same profile values.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const parser = require('../lib/textParser');
const { parseDocument } = parser;

const SSC_EN = `SECONDARY SCHOOL CERTIFICATE
BOARD OF INTERMEDIATE AND SECONDARY EDUCATION, DHAKA
Name: MD OMAR FARUK
Father's Name: MD ABDUL KARIM
Mother's Name: MST RAHIMA BEGUM
Date of Birth: 12/05/2002
Institute: Dhaka Collegiate School
Roll No: 123456
Group: Science
GPA: 5.00
Passing Year: 2018
Board: Dhaka`;

const NID_BN = `গণপ্রজাতন্ত্রী বাংলাদেশ সরকার
জাতীয় পরিচয়পত্র
নাম: মো. ওমর ফারুক
পিতার নাম: মো. আব্দুল করিম
মাতার নাম: মোছাঃ রহিমা বেগম
জন্ম তারিখ: ১২ মে ২০০২
জাতীয় পরিচয়পত্র নং: ১৯৯০ ১২৩৪ ৫৬৭৮৯
লিঙ্গ: পুরুষ`;

const CV_EN = `CURRICULUM VITAE
Name: MD OMAR FARUK
Email: omar@example.com
Mobile No: 01712-345678
Designation: Junior Officer
Organization: ABC Limited`;

test('normalisers: Bengali digits, dates, GPA, board, gender, phone, NID', () => {
  assert.equal(parser.bnToEn('১২৩৪৫৬৭৮৯০'), '1234567890');
  assert.equal(parser.normalizeDate('১২ মে ২০০২'), '2002-05-12');
  assert.equal(parser.normalizeDate('12/05/2002'), '2002-05-12');
  assert.equal(parser.normalizeDate('May 12, 1998'), '1998-05-12');
  assert.equal(parser.normalizeDate('31/02/2000'), null, 'impossible date is rejected');
  assert.equal(parser.normalizeGpa('GPA: ৫.০০'), '5.00');
  assert.equal(parser.normalizeGpa('GPA 5'), '5.00');
  assert.equal(parser.normalizeGpa('9.5'), null);
  assert.equal(parser.normalizeBoard('Dhaka'), 'Dhaka');
  assert.equal(parser.normalizeBoard('চট্টগ্রাম'), 'Chattogram');
  assert.equal(parser.normalizeGender('পুরুষ'), 'Male');
  assert.equal(parser.normalizeGender('female'), 'Female');
  assert.equal(parser.normalizeMobile('+880 1712-345678'), '01712345678');
  assert.equal(parser.normalizeNid('১৯৯০ ১২৩৪ ৫৬৭৮৯'), '1990123456789');
  assert.equal(parser.normalizeNid('12345'), '');
});

test('SSC certificate: name, parents, exam details are found', () => {
  const result = parser.parseDocument(SSC_EN, 'ssc.png');
  const fields = result.fields;

  assert.equal(fields.name.value, 'MD OMAR FARUK');
  assert.equal(fields.fatherName.value, 'MD ABDUL KARIM');
  assert.equal(fields.motherName.value, 'MST RAHIMA BEGUM');
  assert.equal(fields.dob.value, '2002-05-12');
  assert.equal(fields.sscYear.value, '2018');
  assert.equal(fields.sscResultOnly.value, '5.00');
  assert.equal(fields.sscBoard.value, 'Dhaka');
  assert.equal(fields.sscGroup.value, 'Science');
  assert.equal(fields.sscRoll.value, '123456');
  assert.equal(fields.sscExam.value, 'SSC');
  assert.match(fields.institutionNote.value, /^Dhaka Collegiate/);
  for (const entry of Object.values(fields)) {
    assert.ok(['found', 'review'].includes(entry.status));
  }
});

test('NID: Bangla labels, Bangla digits, gender', () => {
  const result = parser.parseDocument(NID_BN, 'nid.png');
  assert.equal(result.documentType, 'nid');
  assert.equal(result.fields.nameBn.value, 'মো. ওমর ফারুক');
  assert.equal(result.fields.fatherNameBn.value, 'মো. আব্দুল করিম');
  assert.equal(result.fields.motherNameBn.value, 'মোছাঃ রহিমা বেগম');
  assert.equal(result.fields.dob.value, '2002-05-12');
  assert.equal(result.fields.gender.value, 'Male');
  assert.equal(result.fields.nid.value, '1990123456789');
});

test("applicant name is never taken from the father's line", () => {
  const result = parser.parseDocument("Father's Name: MD ABDUL KARIM\nMother's Name: MST RAHIMA", 'x.png');
  assert.equal(result.fields.name, undefined);
  assert.equal(result.fields.fatherName.value, 'MD ABDUL KARIM');
});

test('CV: contact details and experience', () => {
  const result = parser.parseDocument(CV_EN, 'cv.png');
  assert.equal(result.documentType, 'cv');
  assert.equal(result.fields.phone.value, '01712345678');
  assert.equal(result.fields.email.value, 'omar@example.com');
  assert.equal(result.fields.expDesignation.value, 'Junior Officer');
  assert.equal(result.fields.expOrganization.value, 'ABC Limited');
});

test('two documents disagreeing on the date produce a conflict', () => {
  const first = parser.parseDocument(SSC_EN, 'ssc.png');
  const second = parser.parseDocument(NID_BN.replace('২০০২', '২০০১'), 'nid.png');
  const merged = parser.mergeDocuments([first, second], ['ssc.png', 'nid.png']);

  assert.equal(merged.fields.dob.status, 'conflict');
  assert.ok(merged.conflicts.dob.length >= 2, 'both values are offered for review');
  assert.ok(merged.fields.dob.value, 'a value is still suggested');
  assert.equal(merged.fields.fatherNameBn.status, 'found');
  assert.equal(merged.parserVersion, parser.PARSER_VERSION);
});

test('agreement between documents raises confidence instead of conflicting', () => {
  const a = parser.parseDocument(SSC_EN, 'a.png');
  const b = parser.parseDocument(SSC_EN, 'b.png');
  const merged = parser.mergeDocuments([a, b], ['a.png', 'b.png']);
  assert.equal(merged.fields.name.value, 'MD OMAR FARUK');
  assert.ok(merged.fields.name.confidence > 0.95);
  assert.deepEqual(merged.conflicts, {});
});

test('empty or unreadable text is honest about it', () => {
  const result = parser.parseDocument('', 'blank.png');
  assert.deepEqual(result.fields, {});
  assert.ok(result.warnings.length > 0);
  assert.equal(result.documentType, 'other');
});

test('parser does not invent fields from random words', () => {
  const result = parser.parseDocument('আবহাওয়ার খবর\nআজ বৃষ্টি হবে', 'news.png');
  assert.equal(result.fields.name, undefined);
  assert.equal(result.fields.phone, undefined);
  assert.equal(result.fields.dob, undefined);
});

// --------------------------------------------------- career-profile fields
test('the extra profile columns are read from a NID', () => {
  const text = [
    'NATIONAL ID CARD',
    'Name: MD RAHIM UDDIN',
    'Blood Group: B+',
    'Marital Status: Married',
    'Nationality: Bangladeshi',
    'Religion: Islam',
    'Occupation: Teacher',
    'ঠিকানা: গ্রাম: রামপুর, ডাকঘর: সদর, উপজেলা: কুমিল্লা সদর, জেলা: কুমিল্লা, পোস্ট কোড: ৩৫০০'
  ].join('\n');

  const { fields } = parser.parseDocument(text, 'nid.jpg');
  assert.equal(fields.bloodGroup.value, 'B+');
  assert.equal(fields.maritalStatus.value, 'Married');
  assert.equal(fields.nationality.value, 'Bangladeshi');
  assert.equal(fields.religion.value, 'Islam');
  assert.equal(fields.occupation.value, 'Teacher');
  assert.equal(fields.presentVillage.value, 'রামপুর');
  assert.equal(fields.presentUpazila.value, 'কুমিল্লা সদর');
  assert.equal(fields.presentPostOffice.value, 'সদর');
  // "জেলা" must not be read out of "উপজেলা".
  assert.equal(fields.district.value, 'কুমিল্লা');
  assert.equal(fields.presentPostCode.value, '3500', 'the post code is sent as ASCII');
});

test('the address block is not confused with an office address', () => {
  const text = ['CURRICULUM VITAE', 'Name: MD RAHIM', 'Office Address: Motijheel, Dhaka 1000'].join('\n');
  const { fields } = parser.parseDocument(text, 'cv.jpg');
  assert.equal(fields.presentPostCode, undefined);
  assert.equal(fields.district, undefined);
});

test('two jobs in one CV become two experiences, not one merged blob', () => {
  const text = [
    'CURRICULUM VITAE',
    'Organization: ABC Ltd',
    'Designation: Officer',
    'From: 01/02/2019',
    'To: 31/12/2021',
    'Office Address: Motijheel, Dhaka',
    'Organization: XYZ Bank',
    'Designation: Assistant Manager',
    'From: 05 January 2022',
    'To: present'
  ].join('\n');

  const result = parser.parseDocument(text, 'cv.jpg');
  assert.equal(result.experiences.length, 2);
  assert.deepEqual(
    result.experiences.map((entry) => [entry.organization, entry.designation, entry.from]),
    [
      ['ABC Ltd', 'Officer', '2019-02-01'],
      ['XYZ Bank', 'Assistant Manager', '2022-01-05']
    ]
  );
  // Dates must not leak from the previous job into the next one.
  assert.equal(result.experiences[1].to, '');
  assert.equal(result.experiences[1].current, true);
  // The single form block shows the newest job.
  assert.equal(result.fields.expOrganization.value, 'ABC Ltd');
});

test('experiences from separate documents are unioned, not overwritten', () => {
  const a = parser.parseDocument('Organization: ABC Ltd\nDesignation: Officer', 'a.jpg');
  const b = parser.parseDocument('Organization: XYZ Bank\nDesignation: Manager', 'b.jpg');
  const merged = parser.mergeDocuments([a, b], ['a.jpg', 'b.jpg']);
  assert.equal(merged.experiences.length, 2);
  // The same job in two documents is stored once.
  const again = parser.mergeDocuments([a, a], ['a.jpg', 'a2.jpg']);
  assert.equal(again.experiences.length, 1);
});

// ------------------------------------------------------- document types
test('the thirteen document kinds are told apart by their own wording', () => {
  const cases = [
    ['NATIONAL ID CARD\nName: MD RAHIM\nNID No: 1998234567', 'nid'],
    ['BIRTH REGISTRATION CERTIFICATE\nজন্ম নিবন্ধন নং: 19981234567890123', 'birth_certificate'],
    ['SECONDARY SCHOOL CERTIFICATE\nS.S.C\nBoard: Dhaka\nGPA: 4.83', 'ssc_certificate'],
    ['S.S.C MARKSHEET\nমাধ্যমিক সার্টিফিকেট\nপ্রাপ্ত নম্বর: ৮৫০', 'ssc_marksheet'],
    ['HIGHER SECONDARY CERTIFICATE\nH.S.C\nBoard: Rajshahi', 'hsc_certificate'],
    ['H.S.C MARKSHEET\nউচ্চ মাধ্যমিক সার্টিফিকেট', 'hsc_marksheet'],
    ['BACHELOR OF SCIENCE\nCERTIFICATE\nUniversity of Dhaka', 'graduation_certificate'],
    ['ACADEMIC TRANSCRIPT\nBachelor degree\nUniversity of Dhaka\nCGPA: 3.45', 'graduation_transcript'],
    ['MASTER OF ARTS CERTIFICATE\nUniversity of Dhaka\nসনদপত্র', 'masters_certificate'],
    ['TRANSCRIPT OF MARKS\nM.A. Final\nUniversity of Dhaka', 'masters_transcript'],
    ['EXPERIENCE CERTIFICATE\nOrganization: ABC Ltd\nDesignation: Officer', 'experience'],
    ['CURRICULUM VITAE\nName: MD RAHIM\nExperience', 'cv'],
    ['PASSPORT\nPassport No: AB1234567', 'passport'],
    ['একটি সাধারণ চিঠি — কোনো পরিচয় নেই', 'other']
  ];
  for (const [text, expected] of cases) {
    const result = parseDocument(text, 'file.jpg');
    assert.equal(result.documentType, expected, text.slice(0, 40));
  }
});

test('an unclear document stays "other" instead of guessing a field', () => {
  const result = parseDocument('কিছু লেখা আছে কিন্তু কোনো লেবেল নেই\n১২৩৪৫', 'misc.jpg');
  assert.equal(result.documentType, 'other');
});

// ------------------------------------------------ real-world OCR noise
const NOISY_NID = [
  'গণপ্রজাতন্ত্রী বাংলাদেশ সরকার',
  'জাতীয় পরিচয়পত্র',
  'নাম',
  'মোঃ রহিম উদ্দিন',
  'পিতার নাম',
  'মোঃ করিম উদ্দিন',
  'মাতার নাম  মোসাঃ রহিমা বেগম',
  'জন্ম তারিখ  ১৫/০৮/২০০২',
  'জাতীয় পরিচয়পত্র নং  ১৯৯৮ ২৩৪৫ ৬৭',
  'রক্তের গ্রুপ  B+',
  'ঠিকানা: গ্রাম: মিরপুর, ডাকঘর: শেওড়াপাড়া, জেলা: ঢাকা',
  'Mobile 01 7000000 00'
].join('\n');

test('a phone photo with dropped colons and split words still yields the card', () => {
  const result = parseDocument(NOISY_NID, 'nid.jpg');
  assert.equal(result.documentType, 'nid');

  assert.equal(result.fields.nameBn.value, 'মোঃ রহিম উদ্দিন');
  assert.equal(result.fields.fatherNameBn.value, 'মোঃ করিম উদ্দিন');
  assert.equal(result.fields.motherNameBn.value, 'মোসাঃ রহিমা বেগম');
  assert.equal(result.fields.dob.value, '2002-08-15');
  assert.equal(result.fields.nid.value, '1998234567');
  assert.equal(result.fields.phone.value, '01700000000');
  assert.equal(result.fields.bloodGroup.value, 'B+');
  assert.equal(result.fields.district.value, 'ঢাকা');

  // A short label must never be cut out of a longer word ("পিতার নাম" ≠ "পিতা").
  assert.notEqual(result.fields.fatherNameBn.value, 'র নাম');
});

test('the three label layouts all produce the same value', () => {
  const layouts = [
    ["Father's Name: Md. Karim Uddin"],
    ["Father's Name", 'Md. Karim Uddin'],
    ['পিতার নাম', 'মোঃ করিম উদ্দিন']
  ];
  const values = layouts.map((lines) => {
    const result = parseDocument(['Name: MD RAHIM UDDIN', ...lines].join('\n'), 'doc.jpg');
    return (result.fields.fatherName || result.fields.fatherNameBn || {}).value;
  });
  assert.deepEqual(values, ['Md. Karim Uddin', 'Md. Karim Uddin', 'মোঃ করিম উদ্দিন']);
});

test('OCR letter/digit confusions inside a number are repaired, not invented', () => {
  const result = parseDocument('NID No: 19982345G7\nName: MD RAHIM', 'nid.jpg');
  // "G" is not a digit and is not one of the known confusions, so the NID must
  // not be guessed; the field is simply absent.
  assert.equal(result.fields.nid, undefined);

  const fixed = parseDocument('NID No: l998234567\nName: MD RAHIM', 'nid.jpg');
  assert.equal(fixed.fields.nid.value, '1998234567');
});
