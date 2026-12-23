'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createApp } = require('../app');
const { loadConfig } = require('../lib/config');
const { buildProfileUpdateFromApprovedFields } = require('../routes/converterRoutes');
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

test('buildProfileUpdateFromApprovedFields merges approved fields without wiping existing values', () => {
  const existing = {
    full_name: 'EXISTING NAME',
    mobile_number: '01711111111',
    date_of_birth: '1998-01-01',
    nid_number: '1234567890',
    district: 'Dhaka',
    application_data: {
      name: 'EXISTING NAME',
      fatherName: 'OLD FATHER',
      typingSpeed: 'EN 30 WPM'
    }
  };

  const approved = {
    name: 'MD OMAR FARUK',
    sscBoard: 'Dhaka',
    sscYear: '2016',
    sscResultOnly: 'GPA 5.00',
    fatherName: '' // empty should not overwrite OLD FATHER
  };

  const out = buildProfileUpdateFromApprovedFields(approved, existing);
  assert.equal(out.full_name, 'MD OMAR FARUK');
  assert.equal(out.mobile_number, '01711111111');
  assert.equal(out.nid_number, '1234567890');
  assert.equal(out.application_data.fatherName, 'OLD FATHER');
  assert.equal(out.application_data.typingSpeed, 'EN 30 WPM');
  assert.equal(out.ssc_result_board, 'Dhaka • 2016 • GPA 5.00');
  assert.equal(out.highest_education, 'SSC');
});

test('converter endpoints enforce auth, cross-user isolation, and idempotent confirm', async () => {
  // Start a tiny local stub mimicking the Python FastAPI /extract service
  const stubPy = http.createServer((req, res) => {
    if (req.url === '/extract' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          parser_version: '1.0.0',
          documents: [
            {
              file_name: 'ssc.pdf',
              checksum: 'abc123',
              extraction_method: 'digital_pdf',
              detected_category: 'ssc_certificate',
              extracted_text: 'Board: Dhaka\nPassing Year: 2016\nGPA: 5.00',
              fields: {
                sscBoard: { key: 'sscBoard', label: 'SSC Board', value: 'Dhaka', status: 'extracted' },
                sscYear: { key: 'sscYear', label: 'SSC Year', value: '2016', status: 'extracted' }
              }
            }
          ],
          merged_fields: {
            sscBoard: { key: 'sscBoard', label: 'SSC Board', value: 'Dhaka', status: 'extracted' },
            sscYear: { key: 'sscYear', label: 'SSC Year', value: '2016', status: 'extracted' }
          },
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
        { id: userA.id, client_code: 'CLIENT-0001', full_name: 'User A', email: 'a@example.com', application_data: {} },
        { id: userB.id, client_code: 'CLIENT-0002', full_name: 'User B', email: 'b@example.com', application_data: {} }
      ],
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
    // 1. Unauthorized upload rejected
    const unauth = await fetch(`${baseUrl}/api/converter/extract`, { method: 'POST' });
    assert.equal(unauth.status, 401);

    // 2. Bad magic bytes rejected
    const badForm = new FormData();
    badForm.append('files', new Blob(['NOT_A_PDF'], { type: 'application/pdf' }), 'fake.pdf');
    const badRes = await fetch(`${baseUrl}/api/converter/extract`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-a' },
      body: badForm
    });
    assert.equal(badRes.status, 400);

    // 3. Valid PDF extract as User A
    const goodForm = new FormData();
    goodForm.append('files', new Blob(['%PDF-1.4\n1 0 obj\n%%EOF'], { type: 'application/pdf' }), 'ssc.pdf');
    const okRes = await fetch(`${baseUrl}/api/converter/extract`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-a' },
      body: goodForm
    });
    assert.equal(okRes.status, 200);
    const extracted = await okRes.json();
    assert.ok(extracted.sessionId);
    assert.equal(extracted.status, 'review_required');

    // 4. Cross-user isolation: User B cannot read User A's session
    const crossRes = await fetch(`${baseUrl}/api/converter/sessions/${extracted.sessionId}`, {
      headers: { Authorization: 'Bearer token-b' }
    });
    assert.equal(crossRes.status, 404);

    // 5. User A confirms edited values
    const confirm1 = await fetch(`${baseUrl}/api/converter/sessions/${extracted.sessionId}/confirm`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { sscBoard: 'Dhaka', sscYear: '2016', sscResultOnly: 'GPA 5.00' } })
    });
    assert.equal(confirm1.status, 200);
    const c1Body = await confirm1.json();
    assert.equal(c1Body.ok, true);
    assert.equal(c1Body.profile.highest_education, 'SSC');

    // 6. Idempotent repeat confirm
    const confirm2 = await fetch(`${baseUrl}/api/converter/sessions/${extracted.sessionId}/confirm`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { sscBoard: 'Dhaka' } })
    });
    assert.equal(confirm2.status, 200);
    const c2Body = await confirm2.json();
    assert.equal(c2Body.alreadyConfirmed, true);
  } finally {
    srv.closeAllConnections?.();
    stubPy.closeAllConnections?.();
    await new Promise((resolve) => srv.close(resolve));
    await new Promise((resolve) => stubPy.close(resolve));
  }
});
