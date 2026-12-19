'use strict';

/**
 * The public "View details" dialog reads whatever the projection exposes.
 * Legacy circulars must keep their exact old shape (no empty boxes), and the
 * server-only columns (official_url / pdf_url) must stay hidden.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { mapDbJobToFrontend } = require('../lib/catalog');

const LEGACY_ROW = {
  id: 92,
  title: 'সার্টিফিকেট সহায়তা',
  title_en: 'Certificate Assistance',
  org: 'জেলা প্রশাসক কার্যালয়, কুষ্টিয়া',
  org_en: 'DC Office, Kushtia',
  start_date: '১৫ ডিসেম্বর ২০২৬',
  start_en: '15 Dec 2026',
  end_date: '১০ জানুয়ারি ২০২৭',
  end_en: '10 Jan 2027',
  fee: 150,
  official_url: 'https://example.gov.bd/apply'
};

test('legacy circulars keep the old identifier and empty extra fields', () => {
  const job = mapDbJobToFrontend(LEGACY_ROW);
  assert.equal(job.jobId, '92');
  assert.equal(job.jobCode, '');
  assert.equal(job.vacancies, '');
  assert.equal(job.qualification, '');
  assert.equal(job.experience, '');
  assert.equal(job.salary, '');
  assert.deepEqual(job.requirements, []);
});

test('the official application link is exposed so visitors can verify it themselves', () => {
  const job = mapDbJobToFrontend(LEGACY_ROW);
  assert.equal(job.officialUrl, 'https://example.gov.bd/apply');
  assert.equal(job.pdfUrl, '');
});

test('only http(s) links reach the browser — no javascript:/data: payloads', () => {
  const hostile = ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'JaVaScRiPt:alert(1)', '#', '', 'not a url'];
  for (const value of hostile) {
    const job = mapDbJobToFrontend({ ...LEGACY_ROW, official_url: value, pdf_url: value });
    assert.equal(job.officialUrl, '', `blocked: ${value}`);
    assert.equal(job.pdfUrl, '', `blocked: ${value}`);
  }

  const ok = mapDbJobToFrontend({ ...LEGACY_ROW, pdf_url: 'https://example.gov.bd/circular.pdf' });
  assert.equal(ok.pdfUrl, 'https://example.gov.bd/circular.pdf');
});

test('positions filled in the new bulk form are projected for the dialog', () => {
  const job = mapDbJobToFrontend({
    ...LEGACY_ROW,
    id: 130,
    job_code: 'JOB-2026-0007',
    vacancies: '১২',
    grade: '১০ম গ্রেড',
    salary: '৳২২,০০০ – ৫৩,০৬০',
    qualification: 'স্নাতক (সম্মান)',
    qualification_en: 'Bachelor (Hons)',
    experience: '২ বছর',
    description: 'বিস্তারিত বিজ্ঞপ্তি অনুযায়ী।',
    requirements: ['বয়সসীমা ১৮–৩০', 'জাতীয়তা: বাংলাদেশী'],
    duties: 'অফিস সহায়ক হিসেবে দায়িত্ব পালন।'
  });

  assert.equal(job.jobId, 'JOB-2026-0007');
  assert.equal(job.jobCode, 'JOB-2026-0007');
  assert.equal(job.vacancies, '১২');
  assert.equal(job.grade, '১০ম গ্রেড');
  assert.equal(job.salary, '৳২২,০০০ – ৫৩,০৬০');
  assert.equal(job.qualificationEn, 'Bachelor (Hons)');
  assert.equal(job.experience, '২ বছর');
  assert.equal(job.requirements.length, 2);
  assert.match(job.description, /বিস্তারিত/);
});
