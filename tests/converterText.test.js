'use strict';

/**
 * Browser-OCR path — `POST /api/converter/text`.
 *
 * The customer's phone reads the picture; the server only ever receives text.
 * These tests lock that contract in:
 *   - no token / no text / oversized text are rejected before any work
 *   - the parser output is normalised (Bengali digits, ISO dates, GPA)
 *   - conflicting documents are flagged instead of silently picked
 *   - only catalogue fields survive, and no image bytes are stored
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../app');
const { loadConfig } = require('../lib/config');
const { createFakeSupabase } = require('./helpers/fakeSupabase');
const { FIELD_GROUPS } = require('../lib/converter');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger;
  }
};

const USER_ID = '11111111-1111-4111-8111-111111111111';
const USERS = { 'user-token': { id: USER_ID, email: 'user@example.com' } };

const NID_TEXT = [
  'জাতীয় পরিচয়পত্র',
  'নাম: মোঃ রহিম উদ্দিন',
  'পিতা: মোঃ করিম উদ্দিন',
  'মাতা: মাছুমা বেগম',
  'জন্ম তারিখ: ১৫/০৮/২০০২',
  'জাতীয় পরিচয়পত্র নং: ১৯৯৮ ২৩৪৫ ৬৭'
].join('\n');

const SSC_TEXT = [
  'Secondary School Certificate',
  'Name: MD RAHIM UDDIN',
  "Father's Name: MD KARIM UDDIN",
  'Board: Dhaka',
  'Roll No: 123456',
  'GPA: ৪.৮৩',
  'Passing Year: ২০১৮'
].join('\n');

function baseTables() {
  return {
    profiles: [
      {
        id: USER_ID,
        full_name: '',
        mobile_number: '',
        date_of_birth: null,
        nid_number: '',
        gender: '',
        application_data: { extraNotes: 'আগের নোট' }
      }
    ],
    client_documents: [],
    job_circulars: [],
    service_packages: [],
    payment_orders: [],
    notifications: [],
    admin_activity_logs: [],
    admin_users: []
  };
}

async function boot({ tables = baseTables(), wrapClient } = {}) {
  const fake = createFakeSupabase({ tables, users: USERS });
  const client = wrapClient ? wrapClient(fake) : fake;
  const config = loadConfig({
    NODE_ENV: 'test',
    SUPABASE_URL: 'https://test-project.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    CREDENTIAL_ENCRYPTION_KEY: 'c'.repeat(64),
    RATE_LIMIT_ENABLED: 'false',
    CONVERTER_ENABLED: 'false'
  });

  // No converter service: the text path must never need one.
  const app = createApp({
    config,
    client,
    anonClient: client,
    logger: silentLogger,
    converterFetch: async () => {
      throw new Error('the text path must not call the OCR service');
    }
  });

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (path, { token, method = 'POST', body } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: response.status, body: json };
  };

  const scan = (token, documents) => call('/api/converter/text', { token, body: { documents } });

  return { client, call, scan, close: () => new Promise((resolve) => server.close(resolve)) };
}

const CATALOGUE = new Set(FIELD_GROUPS.flatMap((group) => group.fields));

// -------------------------------------------------------------------- guards
test('text mode requires a signed-in customer', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.scan(null, [{ filename: 'nid.jpg', text: NID_TEXT }]);
    assert.equal(status, 401);
    assert.equal(body.code, 'invalid_token');
  } finally {
    await app.close();
  }
});

test('empty text lists are rejected before parsing', async () => {
  const app = await boot();
  try {
    const none = await app.scan('user-token', []);
    assert.equal(none.status, 400);
    assert.equal(none.body.code, 'documents_missing');

    const blank = await app.scan('user-token', [{ filename: 'blank.jpg', text: '   ' }]);
    assert.equal(blank.status, 400);
    assert.equal(blank.body.code, 'no_text');
  } finally {
    await app.close();
  }
});

test('oversized text is refused instead of being stored', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.scan('user-token', [
      { filename: 'huge.jpg', text: 'ক'.repeat(20001) }
    ]);
    assert.equal(status, 400);
    assert.equal(body.code, 'text_too_long');
  } finally {
    await app.close();
  }
});

// -------------------------------------------------------------------- happy
test('an NID photo becomes a review draft with normalised fields', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.scan('user-token', [{ filename: 'nid.jpg', text: NID_TEXT }]);
    assert.equal(status, 201);
    assert.equal(body.mode, 'browser-ocr');
    assert.match(body.sessionId, /^[0-9a-f-]{36}$/);
    assert.equal(body.status, 'review_required');

    // Bengali digits and dates are normalised for the form inputs.
    assert.equal(body.draft.fields.nid.value, '1998234567');
    assert.equal(body.draft.fields.dob.value, '2002-08-15');
    assert.equal(body.draft.fields.nameBn.value, 'মোঃ রহিম উদ্দিন');
    assert.equal(body.draft.fields.fatherNameBn.value, 'মোঃ করিম উদ্দিন');

    // Review view is grouped and labelled in Bangla for the UI.
    const personal = body.review.find((group) => group.id === 'personal');
    const nidRow = personal.fields.find((field) => field.key === 'nid');
    assert.equal(nidRow.status, 'found');
    assert.equal(nidRow.labelBn, 'জাতীয় পরিচয়পত্র নম্বর');
    assert.equal(nidRow.suggested, '1998234567');

    assert.equal(body.files.length, 1);
    assert.equal(body.files[0].engine, 'browser-ocr');
    assert.equal(body.files[0].documentType, 'nid');
  } finally {
    await app.close();
  }
});

test('a certificate fills examination fields and drops unknown keys', async () => {
  const app = await boot();
  try {
    const { body } = await app.scan('user-token', [{ filename: 'ssc.jpg', text: SSC_TEXT }]);
    assert.equal(body.draft.fields.sscBoard.value, 'Dhaka');
    assert.equal(body.draft.fields.sscYear.value, '2018');
    assert.equal(body.draft.fields.sscResultOnly.value, '4.83');
    assert.equal(body.draft.fields.name.value, 'MD RAHIM UDDIN');

    for (const key of Object.keys(body.draft.fields)) {
      assert.ok(CATALOGUE.has(key), `${key} must be a real profile field`);
    }
  } finally {
    await app.close();
  }
});

test('two documents with different names are flagged as a conflict', async () => {
  const app = await boot();
  try {
    const { body } = await app.scan('user-token', [
      { filename: 'ssc.jpg', text: SSC_TEXT },
      { filename: 'cv.jpg', text: 'Curriculum Vitae\nName: MD KARIM UDDIN\nMobile: 01711223344' }
    ]);
    assert.equal(body.files.length, 2);
    const { conflicts, fields } = body.draft;
    assert.ok(fields.name, 'a conflicting value is still shown for review');
    assert.equal(fields.name.status, 'conflict');
    assert.ok(Array.isArray(conflicts.name));
    assert.equal(conflicts.name.length, 2);
    assert.deepEqual(
      conflicts.name.map((item) => item.source).sort(),
      ['cv.jpg', 'ssc.jpg']
    );
  } finally {
    await app.close();
  }
});

test('a scan can be tied to upload slots and uploaded documents', async () => {
  const app = await boot();
  try {
    const documentId = '33333333-3333-4333-8333-333333333333';
    const { status, body } = await app.scan('user-token', [
      { filename: 'nid.jpg', text: NID_TEXT, slotKey: 'nid_birth_certificate', documentId },
      { filename: 'ssc.jpg', text: SSC_TEXT, slotKey: 'educational_certificate' }
    ]);
    assert.equal(status, 201);
    assert.deepEqual(body.slots.sort(), ['educational_certificate', 'nid_birth_certificate']);
    assert.deepEqual(body.documentIds, [documentId]);
    assert.equal(body.files[0].slotKey, 'nid_birth_certificate');
    assert.equal(body.files[1].documentId, null);

    const saved = app.client.__store.tables;
    const session = saved.document_import_sessions[0];
    assert.equal(session.source, 'browser_ocr');
    assert.deepEqual([...session.slot_keys].sort(), ['educational_certificate', 'nid_birth_certificate']);
    assert.deepEqual(session.client_document_ids, [documentId]);

    const rows = saved.document_extractions;
    assert.equal(rows[0].slot_key, 'nid_birth_certificate');
    assert.equal(rows[0].client_document_id, documentId);
    assert.equal(rows[0].source, 'browser_ocr');
    assert.equal(rows[0].character_count, NID_TEXT.length);
    assert.ok(Number(rows[0].confidence) > 0);
  } finally {
    await app.close();
  }
});

test('a malformed slot key or upload id is dropped, not stored', async () => {
  const app = await boot();
  try {
    const { body } = await app.scan('user-token', [
      { filename: 'nid.jpg', text: NID_TEXT, slotKey: 'DROP TABLE', documentId: 'not-a-uuid' }
    ]);
    assert.deepEqual(body.slots, []);
    assert.deepEqual(body.documentIds, []);
    assert.equal(body.files[0].slotKey, null);
    assert.equal(body.files[0].documentId, null);
    const row = app.client.__store.tables.document_extractions[0];
    assert.equal(row.slot_key, null);
    assert.equal(row.client_document_id, null);
  } finally {
    await app.close();
  }
});

test('confirming a scan stamps which fields were applied', async () => {
  const app = await boot();
  try {
    const scan = await app.scan('user-token', [{ filename: 'nid.jpg', text: NID_TEXT }]);
    const confirm = await app.call(`/api/converter/sessions/${scan.body.sessionId}/confirm`, {
      token: 'user-token',
      body: { approved: { nid: '1998234567', nameBn: 'মোঃ রহিম উদ্দিন' } }
    });
    assert.equal(confirm.status, 200);
    assert.deepEqual(confirm.body.applied.sort(), ['nameBn', 'nid']);

    const session = app.client.__store.tables.document_import_sessions[0];
    assert.equal(session.status, 'confirmed');
    assert.deepEqual([...session.applied_keys].sort(), ['nameBn', 'nid']);
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------------------ storage
test('only text and fields are persisted — no image bytes', async () => {
  const app = await boot();
  try {
    const { body } = await app.scan('user-token', [{ filename: 'nid.jpg', text: NID_TEXT }]);
    const saved = app.client.__store.tables;
    const sessions = saved.document_import_sessions || [];
    const extractions = saved.document_extractions || [];
    assert.equal(sessions.length, 1, 'a review session is kept for the audit trail');
    assert.equal(sessions[0].status, 'review_required');
    assert.equal(sessions[0].user_id, USER_ID);
    assert.equal(sessions[0].id, body.sessionId);

    assert.equal(extractions.length, 1);
    assert.equal(extractions[0].engine, 'browser-ocr');
    assert.equal(extractions[0].doc_type, 'nid');
    assert.equal(extractions[0].extracted_text, NID_TEXT);
    assert.equal(extractions[0].file_name, 'nid.jpg');
    assert.equal(extractions[0].file_size, NID_TEXT.length, 'size records the text length, not a file');
    assert.equal(extractions[0].mime_type, 'image/*');
    assert.ok(!('file_path' in extractions[0]) && !('bytes' in extractions[0]), 'no image is stored');
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------------- resilience
/**
 * A schema mismatch or a failing constraint must never cost the customer their
 * scan: the review is kept in memory and the reason is reported to the card.
 */
test('a database constraint error keeps the review instead of failing the scan', async () => {
  const audio = (base) => ({
    ...base,
    from(table) {
      if (table !== 'document_import_sessions') return base.from(table);
      const refusal = {
        data: null,
        error: {
          code: '23514',
          message: 'new row violates check constraint "document_import_sessions_source_check"'
        }
      };
      const chain = {
        insert: () => chain,
        select: () => chain,
        single: async () => refusal,
        then: (resolve) => resolve(refusal)
      };
      return chain;
    }
  });

  const app = await boot({ wrapClient: audio });
  try {
    const { status, body } = await app.scan('user-token', [
      { filename: 'nid.jpg', text: NID_TEXT, mimeType: 'image/jpeg' }
    ]);
    assert.equal(status, 201);
    assert.equal(body.ok, true);
    assert.equal(body.storage, 'memory');
    assert.equal(body.storageWarning, '23514 document_import_sessions_source_check');
    // The parsed fields still reach the review, which is the whole point.
    assert.ok(Object.keys(body.draft.fields).length > 0);
    assert.ok(Array.isArray(body.review) && body.review.length > 0);
  } finally {
    await app.close();
  }
});

test('a broken parser cannot hide behind a generic 500', async () => {
  const app = await boot();
  const { errorHandler } = require('../lib/errors');
  const header = {};
  const res = {
    headersSent: false,
    setHeader: (key, value) => {
      header[key] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    }
  };
  const failure = Object.assign(new Error('unexpected'), { diagnostic: 'db: 23503 sessions' });
  errorHandler({ logger: silentLogger })(failure, { id: 'req-1', method: 'POST', originalUrl: '/api/converter/text' }, res, () => {});
  assert.equal(res.statusCode, 500);
  assert.equal(res.payload.code, 'internal_error');
  assert.equal(res.payload.diagnostic, 'db: 23503 sessions');
  // The raw message never reaches the browser.
  assert.match(res.payload.error, /Something went wrong/);

  // 4xx keeps its own message and gets no diagnostic.
  const bad = Object.assign(new Error('আগে অন্তত একটি ডকুমেন্ট স্ক্যান করুন।'), {
    status: 400,
    code: 'documents_missing',
    expose: true,
    diagnostic: 'should not appear'
  });
  const res2 = {
    headersSent: false,
    setHeader: () => {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    }
  };
  errorHandler({ logger: silentLogger })(bad, { id: 'req-2', method: 'POST', originalUrl: '/api/converter/text' }, res2, () => {});
  assert.equal(res2.statusCode, 400);
  assert.equal(res2.payload.code, 'documents_missing');
  assert.equal(res2.payload.diagnostic, undefined);
  await app.close();
});

// ------------------------------------------------------ what a scan takes
test('a CV yields every field it prints, plus each job separately', async () => {
  const app = await boot();
  try {
    const cv = [
      'CURRICULUM VITAE',
      'Name: MD RAHIM UDDIN',
      'Gender: Male',
      'Blood Group: B+',
      'Marital Status: Married',
      'Nationality: Bangladeshi',
      'Religion: Islam',
      'Date of Birth: 15/05/1998',
      'Organization: ABC Ltd',
      'Designation: Officer',
      'From: 01/02/2019',
      'To: 31/12/2021'
    ].join('\n');

    const { status, body } = await app.scan('user-token', [{ filename: 'cv.jpg', text: cv }]);
    assert.equal(status, 201);

    assert.equal(body.draft.fields.name.value, 'MD RAHIM UDDIN');
    assert.equal(body.draft.fields.gender.value, 'Male');
    assert.equal(body.draft.fields.bloodGroup.value, 'B+');
    assert.equal(body.draft.fields.maritalStatus.value, 'Married');
    assert.equal(body.draft.fields.nationality.value, 'Bangladeshi');
    assert.equal(body.draft.fields.religion.value, 'Islam');
    assert.equal(body.draft.fields.dob.value, '1998-05-15');

    // The job list is carried so the career tables get one row per job.
    assert.equal(body.draft.experiences.length, 1);
    assert.equal(body.draft.experiences[0].organization, 'ABC Ltd');
    assert.equal(body.draft.experiences[0].designation, 'Officer');
    assert.equal(body.draft.experiences[0].from, '2019-02-01');
    assert.equal(body.draft.experiences[0].to, '2021-12-31');
  } finally {
    await app.close();
  }
});

test('a five-page PDF has every page parsed, not only the first', async () => {
  const app = await boot();
  try {
    const pages = [
      { page: 1, method: 'text-layer', chars: 120 },
      { page: 2, method: 'text-layer', chars: 95 },
      { page: 3, method: 'ocr', chars: 210 },
      { page: 4, method: 'failed', chars: 0 },
      { page: 5, method: 'ocr', chars: 180 }
    ];
    // The client joins the pages in order; page 5 carries the second job.
    const text = [
      'Name: MD RAHIM UDDIN',
      'Father Name: MD KARIM UDDIN',
      'NID No: 1998234567',
      'Date of Birth: 15/05/1998',
      'Organization: ABC Ltd',
      'Designation: Officer',
      'From: 01/02/2019',
      'To: 31/12/2021',
      'Organization: XYZ Limited',
      'Designation: Senior Executive',
      'From: 01/01/2022',
      'To: 30/06/2024'
    ].join('\n');

    const { status, body } = await app.scan('user-token', [
      { filename: 'profile.pdf', text, mimeType: 'application/pdf', pages }
    ]);
    assert.equal(status, 201);

    assert.equal(body.files[0].pages, 5);
    assert.equal(body.files[0].includedPages, 4, 'a failed page is counted, not hidden');
    assert.equal(body.files[0].textLength > 200, true);

    // Values that live on different pages all arrive.
    assert.equal(body.draft.fields.name.value, 'MD RAHIM UDDIN');
    assert.equal(body.draft.fields.fatherName.value, 'MD KARIM UDDIN');
    assert.equal(body.draft.fields.nid.value, '1998234567');
    assert.equal(body.draft.fields.dob.value, '1998-05-15');
    assert.equal(body.draft.experiences.length, 2);
  } finally {
    await app.close();
  }
});

test('the parser still reads everything for later use', () => {
  const { parseDocument } = require('../lib/textParser');
  const parsed = parseDocument(
    ['Name: MD RAHIM', 'Blood Group: B+', 'Organization: ABC Ltd', 'Designation: Officer'].join('\n'),
    'cv.jpg'
  );
  assert.equal(parsed.fields.bloodGroup.value, 'B+');
  assert.equal(parsed.experiences.length, 1);
});

test('two documents with different names are flagged as a conflict', async () => {
  const app = await boot();
  try {
    const { body } = await app.scan('user-token', [
      { filename: 'ssc.jpg', text: SSC_TEXT },
      { filename: 'cv.jpg', text: 'Curriculum Vitae\nName: MD KARIM UDDIN\nMobile: 01711223344' }
    ]);
    assert.equal(body.files.length, 2);
    const { conflicts, fields } = body.draft;
    assert.ok(fields.name, 'a conflicting value is still shown for review');
    assert.equal(fields.name.status, 'conflict');
    assert.ok(Array.isArray(conflicts.name));
    assert.equal(conflicts.name.length, 2);
    assert.deepEqual(
      conflicts.name.map((item) => item.source).sort(),
      ['cv.jpg', 'ssc.jpg']
    );
  } finally {
    await app.close();
  }
});

test('a scan can be tied to upload slots and uploaded documents', async () => {
  const app = await boot();
  try {
    const documentId = '33333333-3333-4333-8333-333333333333';
    const { status, body } = await app.scan('user-token', [
      { filename: 'nid.jpg', text: NID_TEXT, slotKey: 'nid_birth_certificate', documentId },
      { filename: 'ssc.jpg', text: SSC_TEXT, slotKey: 'educational_certificate' }
    ]);
    assert.equal(status, 201);
    assert.deepEqual(body.slots.sort(), ['educational_certificate', 'nid_birth_certificate']);
    assert.deepEqual(body.documentIds, [documentId]);
    assert.equal(body.files[0].slotKey, 'nid_birth_certificate');
    assert.equal(body.files[1].documentId, null);

    const saved = app.client.__store.tables;
    const session = saved.document_import_sessions[0];
    assert.equal(session.source, 'browser_ocr');
    assert.deepEqual([...session.slot_keys].sort(), ['educational_certificate', 'nid_birth_certificate']);
    assert.deepEqual(session.client_document_ids, [documentId]);

    const rows = saved.document_extractions;
    assert.equal(rows[0].slot_key, 'nid_birth_certificate');
    assert.equal(rows[0].client_document_id, documentId);
    assert.equal(rows[0].source, 'browser_ocr');
    assert.equal(rows[0].character_count, NID_TEXT.length);
    assert.ok(Number(rows[0].confidence) > 0);
  } finally {
    await app.close();
  }
});

test('a malformed slot key or upload id is dropped, not stored', async () => {
  const app = await boot();
  try {
    const { body } = await app.scan('user-token', [
      { filename: 'nid.jpg', text: NID_TEXT, slotKey: 'DROP TABLE', documentId: 'not-a-uuid' }
    ]);
    assert.deepEqual(body.slots, []);
    assert.deepEqual(body.documentIds, []);
    assert.equal(body.files[0].slotKey, null);
    assert.equal(body.files[0].documentId, null);
    const row = app.client.__store.tables.document_extractions[0];
    assert.equal(row.slot_key, null);
    assert.equal(row.client_document_id, null);
  } finally {
    await app.close();
  }
});

test('confirming a scan stamps which fields were applied', async () => {
  const app = await boot();
  try {
    const scan = await app.scan('user-token', [{ filename: 'nid.jpg', text: NID_TEXT }]);
    const confirm = await app.call(`/api/converter/sessions/${scan.body.sessionId}/confirm`, {
      token: 'user-token',
      body: { approved: { nid: '1998234567', nameBn: 'মোঃ রহিম উদ্দিন' } }
    });
    assert.equal(confirm.status, 200);
    assert.deepEqual(confirm.body.applied.sort(), ['nameBn', 'nid']);

    const session = app.client.__store.tables.document_import_sessions[0];
    assert.equal(session.status, 'confirmed');
    assert.deepEqual([...session.applied_keys].sort(), ['nameBn', 'nid']);
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------------------ storage
test('only text and fields are persisted — no image bytes', async () => {
  const app = await boot();
  try {
    const { body } = await app.scan('user-token', [{ filename: 'nid.jpg', text: NID_TEXT }]);
    const saved = app.client.__store.tables;
    const sessions = saved.document_import_sessions || [];
    const extractions = saved.document_extractions || [];
    assert.equal(sessions.length, 1, 'a review session is kept for the audit trail');
    assert.equal(sessions[0].status, 'review_required');
    assert.equal(sessions[0].user_id, USER_ID);
    assert.equal(sessions[0].id, body.sessionId);

    assert.equal(extractions.length, 1);
    assert.equal(extractions[0].engine, 'browser-ocr');
    assert.equal(extractions[0].doc_type, 'nid');
    assert.equal(extractions[0].extracted_text, NID_TEXT);
    assert.equal(extractions[0].file_name, 'nid.jpg');
    assert.equal(extractions[0].file_size, NID_TEXT.length, 'size records the text length, not a file');
    assert.equal(extractions[0].mime_type, 'image/*');
    assert.ok(!('file_path' in extractions[0]) && !('bytes' in extractions[0]), 'no image is stored');
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------------- resilience
/**
 * A schema mismatch or a failing constraint must never cost the customer their
 * scan: the review is kept in memory and the reason is reported to the card.
 */
test('a database constraint error keeps the review instead of failing the scan', async () => {
  const audio = (base) => ({
    ...base,
    from(table) {
      if (table !== 'document_import_sessions') return base.from(table);
      const refusal = {
        data: null,
        error: {
          code: '23514',
          message: 'new row violates check constraint "document_import_sessions_source_check"'
        }
      };
      const chain = {
        insert: () => chain,
        select: () => chain,
        single: async () => refusal,
        then: (resolve) => resolve(refusal)
      };
      return chain;
    }
  });

  const app = await boot({ wrapClient: audio });
  try {
    const { status, body } = await app.scan('user-token', [
      { filename: 'nid.jpg', text: NID_TEXT, mimeType: 'image/jpeg' }
    ]);
    assert.equal(status, 201);
    assert.equal(body.ok, true);
    assert.equal(body.storage, 'memory');
    assert.equal(body.storageWarning, '23514 document_import_sessions_source_check');
    // The parsed fields still reach the review, which is the whole point.
    assert.ok(Object.keys(body.draft.fields).length > 0);
    assert.ok(Array.isArray(body.review) && body.review.length > 0);
  } finally {
    await app.close();
  }
});

test('a broken parser cannot hide behind a generic 500', async () => {
  const app = await boot();
  const { errorHandler } = require('../lib/errors');
  const header = {};
  const res = {
    headersSent: false,
    setHeader: (key, value) => {
      header[key] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    }
  };
  const failure = Object.assign(new Error('unexpected'), { diagnostic: 'db: 23503 sessions' });
  errorHandler({ logger: silentLogger })(failure, { id: 'req-1', method: 'POST', originalUrl: '/api/converter/text' }, res, () => {});
  assert.equal(res.statusCode, 500);
  assert.equal(res.payload.code, 'internal_error');
  assert.equal(res.payload.diagnostic, 'db: 23503 sessions');
  // The raw message never reaches the browser.
  assert.match(res.payload.error, /Something went wrong/);

  // 4xx keeps its own message and gets no diagnostic.
  const bad = Object.assign(new Error('আগে অন্তত একটি ডকুমেন্ট স্ক্যান করুন।'), {
    status: 400,
    code: 'documents_missing',
    expose: true,
    diagnostic: 'should not appear'
  });
  const res2 = {
    headersSent: false,
    setHeader: () => {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    }
  };
  errorHandler({ logger: silentLogger })(bad, { id: 'req-2', method: 'POST', originalUrl: '/api/converter/text' }, res2, () => {});
  assert.equal(res2.statusCode, 400);
  assert.equal(res2.payload.code, 'documents_missing');
  assert.equal(res2.payload.diagnostic, undefined);
  await app.close();
});

// ------------------------------------------------- what a scan may take
test('the parser still reads everything for later use', () => {
  const { parseDocument } = require('../lib/textParser');
  const parsed = parseDocument(
    ['Name: MD RAHIM', 'Blood Group: B+', 'Organization: ABC Ltd', 'Designation: Officer'].join('\n'),
    'cv.jpg'
  );
  assert.equal(parsed.fields.bloodGroup.value, 'B+');
  assert.equal(parsed.experiences.length, 1);
});

test('confirming a scan writes the profile row and one row per job', async () => {
  const tables = baseTables();
  tables.profile_upload_data = [];
  tables.profile_work_experiences = [];
  const app = await boot({ tables });
  try {
    const text = [
      'CURRICULUM VITAE',
      'Name: MD RAHIM UDDIN',
      'Gender: Male',
      'Blood Group: B+',
      'Organization: ABC Company',
      'Designation: Manager',
      'From: 01/01/2020',
      'To: 31/12/2021',
      'Organization: XYZ Limited',
      'Designation: Senior Executive',
      'From: 01/01/2022',
      'To: 30/06/2024',
      'Organization: DEF Organization',
      'Designation: Officer',
      'From: 01/07/2024',
      'To: Present'
    ].join('\n');

    const scan = await app.scan('user-token', [{ filename: 'cv.jpg', text }]);
    assert.equal(scan.status, 201);
    assert.equal(scan.body.draft.experiences.length, 3);

    const approved = {};
    for (const [key, entry] of Object.entries(scan.body.draft.fields)) approved[key] = entry.value;
    approved.expApplicable = true;

    const confirm = await app.call(`/api/converter/sessions/${scan.body.sessionId}/confirm`, {
      token: 'user-token',
      body: { approved }
    });

    assert.equal(confirm.status, 200);
    assert.ok(confirm.body.uploadData);
    assert.equal(confirm.body.uploadData.saved, true);

    const row = app.client.__store.tables.profile_upload_data[0];
    assert.equal(row.full_name, 'MD RAHIM UDDIN');
    assert.equal(row.gender, 'Male');
    assert.equal(row.blood_group, 'B+');

    // One row per job — never one merged blob, never a duplicate.
    const rows = app.client.__store.tables.profile_work_experiences;
    assert.equal(rows.length, 3);
    assert.deepEqual(
      rows.map((item) => item.organization_name).sort(),
      ['ABC Company', 'DEF Organization', 'XYZ Limited']
    );
    assert.deepEqual(
      rows.map((item) => item.designation_rank).sort(),
      ['Manager', 'Officer', 'Senior Executive']
    );
    const abc = rows.find((item) => item.organization_name === 'ABC Company');
    assert.equal(abc.from_date, '2020-01-01');
    assert.equal(abc.to_date, '2021-12-31');
    assert.equal(abc.display_order, 0);
  } finally {
    await app.close();
  }
});


// ------------------------------------------------------------- diagnostics
test('the response carries every processing stage, with sensitive values masked', async () => {
  const app = await boot();
  try {
    const text = [
      'NATIONAL ID',
      'Name: MD RAHIM UDDIN',
      'Father Name: MD KARIM UDDIN',
      'NID No: 1998234567',
      'Mobile: 01700000000',
      'Date of Birth: 15/08/1998'
    ].join('\n');
    const pages = [{ page: 1, method: 'text-layer', chars: text.length }];
    const { status, body } = await app.scan('user-token', [
      { filename: 'nid.pdf', text, mimeType: 'application/pdf', pages }
    ]);
    assert.equal(status, 201);

    const diag = body.diagnostics;
    assert.ok(diag, 'diagnostics are part of the response');

    // Stage A/B: the file and its pages.
    assert.equal(diag.files.length, 1);
    assert.equal(diag.files[0].filename, 'nid.pdf');
    assert.equal(diag.files[0].pages, 1);
    assert.equal(diag.files[0].pageDetails[0].ok, true);
    assert.equal(diag.files[0].pageDetails[0].method, 'text-layer');

    // Stage C: the recognised text is there, but the digits are masked.
    assert.match(diag.files[0].pageDetails[0].text, /Name: MD RAHIM UDDIN/);
    assert.equal(diag.files[0].pageDetails[0].text.includes('1998234567'), false);

    // Stage D: every field with status/confidence/source.
    assert.equal(diag.fields.name.value, 'MD RAHIM UDDIN');
    assert.equal(diag.fields.name.status, 'found');
    assert.equal(diag.fields.nid.value.endsWith('567'), true);
    assert.equal(diag.fields.nid.value.includes('1998'), false);
    assert.equal(diag.counts.found >= 4, true);

    // Stage E: field → form input → database column.
    const nidRow = diag.mapping.find((item) => item.key === 'nid');
    assert.deepEqual(nidRow, {
      key: 'nid',
      input: 'nid',
      column: 'nid_number',
      status: 'mapped',
      reason: ''
    });
    assert.equal(diag.mapping.every((item) => item.status === 'mapped'), true);
  } finally {
    await app.close();
  }
});
