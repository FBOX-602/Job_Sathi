'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createApp } = require('../app');
const { loadConfig } = require('../lib/config');
const {
  normalizeToProfileUploadColumns,
  buildNonDestructiveOcrMerge,
  normalizeWorkExperiences
} = require('../lib/profileUploadData');
const { validateConverterFile } = require('../routes/converterRoutes');
const { createFakeSupabase } = require('./helpers/fakeSupabase');

function baseConfig(overrides = {}) {
  return {
    ...loadConfig({
      NODE_ENV: 'test',
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_ANON_KEY: 'anon-key',
      SUPABASE_SERVICE_ROLE_KEY: 'service-key',
      CREDENTIAL_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      ALLOWED_ORIGIN: 'http://127.0.0.1:3000',
      RATE_LIMIT_ENABLED: 'false'
    }),
    ...overrides
  };
}

test('normalizeToProfileUploadColumns maps form aliases and DB columns cleanly', () => {
  const mapped = normalizeToProfileUploadColumns({
    name: 'Rahim Ahmed',
    fatherName: 'Karim Ahmed',
    dob: '1998-05-15',
    phone: '01712345678',
    sscBoard: 'Dhaka',
    sscYear: '2016',
    sscResultOnly: 'GPA 5.00',
    mastersExam: 'M.Sc',
    consent: true
  });

  assert.equal(mapped.full_name, 'Rahim Ahmed');
  assert.equal(mapped.father_name_en, 'Karim Ahmed');
  assert.equal(mapped.date_of_birth, '1998-05-15');
  assert.equal(mapped.mobile_number, '01712345678');
  assert.equal(mapped.ssc_board, 'Dhaka');
  assert.equal(mapped.ssc_passing_year, 2016);
  assert.equal(mapped.ssc_result, 'GPA 5.00');
  assert.equal(mapped.masters_applicable, true);
  assert.equal(mapped.declaration_accepted, true);
});

test('buildNonDestructiveOcrMerge never overwrites existing non-empty customer values', () => {
  const existing = {
    full_name: 'EXISTING CUSTOMER NAME',
    mobile_number: '01711111111',
    ssc_board: ''
  };
  const ocrIncoming = {
    full_name: 'NOISY OCR NAME',
    mobile_number: '01899999999',
    ssc_board: 'Dhaka',
    ssc_passing_year: 2016
  };
  const patch = buildNonDestructiveOcrMerge(existing, ocrIncoming);
  assert.equal(patch.full_name, undefined);
  assert.equal(patch.mobile_number, undefined);
  assert.equal(patch.ssc_board, 'Dhaka');
  assert.equal(patch.ssc_passing_year, 2016);
});

test('normalizeWorkExperiences cleans multiple rows', () => {
  const rows = normalizeWorkExperiences([
    { organization_name: 'Org A', designation_rank: 'Dev', from_date: '2021-01-01', to_date: '2022-12-31' },
    { organization_name: 'Org B', designation_rank: 'Senior Dev', from_date: '2023-01-01', is_currently_working: true },
    { organization_name: '', designation_rank: '' } // dropped
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].display_order, 0);
  assert.equal(rows[1].is_currently_working, true);
  assert.equal(rows[1].to_date, null);
});

test('validateConverterFile accepts PDF, JPG, PNG, DOCX and rejects spoofed bytes', () => {
  assert.equal(
    validateConverterFile({ originalname: 'a.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.7') }),
    null
  );
  assert.equal(
    validateConverterFile({
      originalname: 'cv.docx',
      mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00])
    }),
    null
  );
  assert.ok(
    validateConverterFile({ originalname: 'fake.pdf', mimetype: 'application/pdf', buffer: Buffer.from('NOTPDF') })
  );
  assert.ok(
    validateConverterFile({ originalname: 'bad.exe', mimetype: 'application/octet-stream', buffer: Buffer.from('MZ\x90\x00') })
  );
});

test('v2 converter + profile endpoints save to profile_upload_data and profile_work_experiences with read-back', async () => {
  const stubPy = http.createServer((req, res) => {
    if (req.url === '/extract' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          parser_version: '2.0.0',
          unified_text: 'DOCUMENT 1 — PAGE 1\n\nName: Rahim Ahmed\nBoard: Dhaka',
          documents: [
            {
              doc_index: 1,
              file_name: 'cv.pdf',
              checksum: 'abc123',
              extraction_method: 'digital_pdf',
              detected_category: 'cv_resume',
              raw_text: 'Name: Rahim Ahmed\nBoard: Dhaka',
              unified_text: 'DOCUMENT 1 — PAGE 1\n\nName: Rahim Ahmed\nBoard: Dhaka',
              fields: {
                full_name: { key: 'full_name', value: 'Rahim Ahmed', source_document: 'cv.pdf', source_page: 1, validation_status: 'valid' }
              }
            }
          ],
          merged_fields: {
            full_name: { key: 'full_name', value: 'Rahim Ahmed', source_document: 'cv.pdf', source_page: 1, validation_status: 'valid' }
          },
          profile_data: {
            full_name: 'Rahim Ahmed',
            ssc_board: 'Dhaka',
            ssc_passing_year: 2016
          },
          work_experiences: [
            { organization_name: 'TechSoft BD', designation_rank: 'Junior Dev', from_date: '2021-01-01', to_date: '2022-12-31' },
            { organization_name: 'DataLab BD', designation_rank: 'Engineer', from_date: '2023-01-01', is_currently_working: true }
          ],
          conflicts: []
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => stubPy.listen(0, '127.0.0.1', resolve));
  const pyPort = stubPy.address().port;

  const userA = { id: '11111111-1111-4111-8111-111111111111', email: 'a@example.com' };
  const userB = { id: '22222222-2222-4222-8222-222222222222', email: 'b@example.com' };

  const fakeDb = createFakeSupabase({
    users: { 'token-a': userA, 'token-b': userB },
    tables: {
      profiles: [
        { id: userA.id, client_code: 'CLIENT-0001', full_name: '', email: 'a@example.com', application_data: {} },
        { id: userB.id, client_code: 'CLIENT-0002', full_name: '', email: 'b@example.com', application_data: {} }
      ],
      profile_upload_data: [],
      profile_work_experiences: [],
      document_import_sessions: [],
      document_extractions: []
    }
  });

  const cfg = baseConfig({
    converter: { serviceUrl: `http://127.0.0.1:${pyPort}`, internalSecret: '', timeoutMs: 5000 }
  });
  const app = createApp({ client: fakeDb, config: cfg, disableRateLimit: true });
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  try {
    // 1. Unauthorized rejected
    const unauth = await fetch(`${baseUrl}/api/converter/extract`, { method: 'POST' });
    assert.equal(unauth.status, 401);

    // 2. Spoofed PDF rejected
    const badForm = new FormData();
    badForm.append('files', new Blob(['NOT_A_PDF'], { type: 'application/pdf' }), 'fake.pdf');
    const badRes = await fetch(`${baseUrl}/api/converter/extract`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-a' },
      body: badForm
    });
    assert.equal(badRes.status, 400);

    // 3. Valid PDF extract saves directly to profile_upload_data + profile_work_experiences
    const goodForm = new FormData();
    goodForm.append('files', new Blob(['%PDF-1.4\n%%EOF'], { type: 'application/pdf' }), 'cv.pdf');
    const okRes = await fetch(`${baseUrl}/api/converter/extract`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-a' },
      body: goodForm
    });
    assert.equal(okRes.status, 200);
    const extracted = await okRes.json();
    assert.equal(extracted.ok, true);
    assert.equal(extracted.status, 'saved_to_database');
    assert.equal(extracted.verified, true);
    assert.equal(extracted.profile.full_name, 'Rahim Ahmed');
    assert.equal(extracted.profile.ssc_board, 'Dhaka');
    assert.equal(extracted.workExperiences.length, 2);
    assert.ok(extracted.unified_text.includes('DOCUMENT 1 — PAGE 1'));

    // 4. Cross-user isolation: User B cannot read User A's session
    const crossRes = await fetch(`${baseUrl}/api/converter/sessions/${extracted.sessionId}`, {
      headers: { Authorization: 'Bearer token-b' }
    });
    assert.equal(crossRes.status, 404);

    // 5. Customer edits profile & clicks Save (PUT /api/profile) with edited work experiences
    const saveRes = await fetch(`${baseUrl}/api/profile`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Rahim Ahmed Edited',
        sscBoard: 'Rajshahi',
        sscYear: '2016',
        work_experiences: [
          { organization_name: 'Edited Org', designation_rank: 'Lead Dev', from_date: '2024-01-01', is_currently_working: true }
        ],
        consent: true
      })
    });
    assert.equal(saveRes.status, 200);
    const savedBody = await saveRes.json();
    assert.equal(savedBody.ok, true);
    assert.equal(savedBody.verified, true);
    assert.equal(savedBody.profile.full_name, 'Rahim Ahmed Edited');
    assert.equal(savedBody.profile.ssc_board, 'Rajshahi');
    assert.equal(savedBody.workExperiences.length, 1);
    assert.equal(savedBody.workExperiences[0].organization_name, 'Edited Org');

    // 6. GET /api/profile confirms persistence after page refresh
    const reloadRes = await fetch(`${baseUrl}/api/profile`, {
      headers: { Authorization: 'Bearer token-a' }
    });
    assert.equal(reloadRes.status, 200);
    const reloaded = await reloadRes.json();
    assert.equal(reloaded.profile.full_name, 'Rahim Ahmed Edited');
    assert.equal(reloaded.workExperiences.length, 1);
  } finally {
    srv.closeAllConnections?.();
    stubPy.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
    await new Promise((resolve) => stubPy.close(resolve));
  }
});
