'use strict';

/**
 * Offline document converter — API behaviour end to end (fake Supabase,
 * fake OCR service: no network, no real files).
 *
 * Coverage:
 *   - auth / origin / rate-limit guards and the "service not deployed" path
 *   - upload validation (extension, MIME, magic bytes, size)
 *   - extraction → review session → preview → confirm
 *   - non-destructive merge (existing profile data is never blanked)
 *   - ownership (another customer's session looks like 404)
 *   - idempotent confirm + in-memory fallback when the migration is missing
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../app');
const { loadConfig } = require('../lib/config');
const { createFakeSupabase } = require('./helpers/fakeSupabase');
const { mergeApprovedProfile, sanitizeApproved, sanitizeDraft } = require('../lib/converter');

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
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const USERS = {
  'user-token': { id: USER_ID, email: 'user@example.com' },
  'other-token': { id: OTHER_ID, email: 'other@example.com' }
};

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n', 'ascii'), Buffer.alloc(64, 2)]);

const EXISTING_PROFILE = {
  id: USER_ID,
  full_name: 'পুরনো নাম',
  mobile_number: '01700000000',
  date_of_birth: '1999-01-01',
  nid_number: '',
  gender: 'Male',
  application_data: { name: 'পুরনো নাম', extraNotes: 'আগের নোট', sscYear: '2015' }
};

function baseTables() {
  return {
    profiles: [{ ...EXISTING_PROFILE, application_data: { ...EXISTING_PROFILE.application_data } }],
    client_documents: [],
    job_circulars: [],
    service_packages: [],
    payment_orders: [],
    notifications: [],
    admin_activity_logs: [],
    admin_users: []
  };
}

const SERVICE_PAYLOAD = {
  ok: true,
  service: 'doc-converter',
  version: 'test',
  parserVersion: '2026-12-25.1',
  draft: {
    parserVersion: '2026-12-25.1',
    fields: {
      name: { value: 'MD OMAR FARUK', status: 'found', confidence: 0.9, source: 'ssc.png' },
      fatherName: { value: 'MD ABDUL KARIM', status: 'found', confidence: 0.8, source: 'ssc.png' },
      dob: { value: '2002-05-12', status: 'review', confidence: 0.6, source: 'ssc.png' },
      sscResultOnly: { value: '5.00', status: 'found', confidence: 0.9, source: 'ssc.png' },
      sscYear: { value: '2018', status: 'found', confidence: 0.9, source: 'ssc.png' },
      email: { value: 'NOT-AN-EMAIL', status: 'found', confidence: 0.5, source: 'ssc.png' },
      unknownField: { value: 'should be dropped', status: 'found' }
    },
    conflicts: { dob: [{ value: '2001-05-12', source: 'nid.png' }] },
    warnings: ['একটি ফাইলে তারিখ দুই রকম পাওয়া গেছে']
  },
  files: [
    {
      filename: 'ssc.png',
      mimeType: 'image/png',
      size: PNG.length,
      checksum: 'abc123',
      engine: 'ocr',
      pages: 1,
      documentType: 'certificate',
      text: 'Name: MD OMAR FARUK\nGPA: 5.00',
      warnings: []
    }
  ]
};

function makeFakeFetch({ calls = [], payload = SERVICE_PAYLOAD, status = 200, body = null } = {}) {
  return async (url, options = {}) => {
    calls.push({ url, options });
    const responseBody = body !== null ? body : payload;
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() {
        return typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody);
      }
    };
  };
}

function brokenConverterTables(client) {
  const failing = {
    select() {
      return failing;
    },
    insert() {
      return failing;
    },
    update() {
      return failing;
    },
    eq() {
      return failing;
    },
    order() {
      return failing;
    },
    limit() {
      return failing;
    },
    async single() {
      return { data: null, error: { code: '42P01', message: 'relation "document_import_sessions" does not exist' } };
    },
    then(resolve) {
      resolve({ data: null, error: { code: '42P01', message: 'relation "document_import_sessions" does not exist' } });
    },
    async maybeSingle() {
      return { data: null, error: { code: '42P01', message: 'relation "document_import_sessions" does not exist' } };
    }
  };
  return {
    ...client,
    from(table) {
      if (table === 'document_import_sessions' || table === 'document_extractions') return failing;
      return client.from(table);
    }
  };
}

async function boot({
  converterEnabled = true,
  brokenTables = false,
  fetchImpl = null,
  tables = baseTables(),
  env = {},
  drive = null
} = {}) {
  const raw = createFakeSupabase({ tables, users: USERS });
  const client = brokenTables ? brokenConverterTables(raw) : raw;

  const config = loadConfig({
    NODE_ENV: 'test',
    SUPABASE_URL: 'https://test-project.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    CREDENTIAL_ENCRYPTION_KEY: 'c'.repeat(64),
    RATE_LIMIT_ENABLED: 'false',
    CONVERTER_ENABLED: converterEnabled ? 'true' : 'false',
    CONVERTER_SERVICE_URL: converterEnabled ? 'http://converter.internal' : '',
    CONVERTER_INTERNAL_SECRET: 'internal-secret',
    ...env
  });

  const fetchCalls = [];
  const app = createApp({
    config,
    client,
    anonClient: raw,
    logger: silentLogger,
    ...(drive ? { drive } : {}),
    converterFetch: fetchImpl || makeFakeFetch({ calls: fetchCalls })
  });

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (path, { token, method = 'GET', body, headers = {}, form = null } = {}) => {
    const init = {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      },
      body: form || (body ? JSON.stringify(body) : undefined)
    };
    const response = await fetch(`${base}${path}`, init);
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: response.status, body: json };
  };

  const upload = async (token, files = [{ name: 'ssc.png', buffer: PNG, type: 'image/png' }]) => {
    const form = new FormData();
    for (const file of files) form.append('files', new Blob([file.buffer], { type: file.type }), file.name);
    return call('/api/converter/extract', { token, method: 'POST', form });
  };

  return { client, raw, call, upload, fetchCalls, close: () => new Promise((resolve) => server.close(resolve)) };
}

// ------------------------------------------------------------------- guards
test('POST /api/converter/extract requires a signed-in customer', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.upload(null);
    assert.equal(status, 401);
    assert.equal(body.code, 'invalid_token');
  } finally {
    await app.close();
  }
});

test('converter stays off until CONVERTER_SERVICE_URL is configured', async () => {
  const app = await boot({ converterEnabled: false });
  try {
    const { status, body } = await app.upload('user-token');
    assert.equal(status, 503);
    assert.equal(body.code, 'converter_disabled');
    assert.match(body.error, /CONVERTER_SERVICE_URL/);
    assert.equal(app.fetchCalls.length, 0, 'no request is made to a service that is not configured');
  } finally {
    await app.close();
  }
});

test('public config advertises the converter only when it is deployed', async () => {
  const on = await boot();
  const off = await boot({ converterEnabled: false });
  try {
    const a = await on.call('/api/public-config');
    const b = await off.call('/api/public-config');
    assert.equal(a.body.converterEnabled, true);
    assert.equal(b.body.converterEnabled, false);
  } finally {
    await on.close();
    await off.close();
  }
});

// ------------------------------------------------------------------ uploads
test('rejects a file whose magic bytes do not match its MIME type', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.upload('user-token', [{ name: 'fake.png', buffer: PDF, type: 'image/png' }]);
    assert.equal(status, 400);
    assert.equal(body.code, 'invalid_signature');
    assert.equal(app.fetchCalls.length, 0, 'invalid files never leave the server');
  } finally {
    await app.close();
  }
});

test('rejects unsupported MIME types and empty uploads', async () => {
  const app = await boot();
  try {
    const gif = await app.upload('user-token', [{ name: 'a.gif', buffer: Buffer.from('GIF89a'), type: 'image/gif' }]);
    assert.equal(gif.status, 400);
    assert.equal(gif.body.code, 'unsupported_type');

    const empty = await app.call('/api/converter/extract', {
      token: 'user-token',
      method: 'POST',
      form: new FormData()
    });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.code, 'files_missing');
  } finally {
    await app.close();
  }
});

// ----------------------------------------------------------------- extract
test('extract forwards the file with the internal secret and returns a review draft', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.upload('user-token');
    assert.equal(status, 201);
    assert.match(body.sessionId, /^[0-9a-f-]{36}$/);
    assert.equal(body.status, 'review_required');
    assert.equal(body.storage, 'database');

    const [forwarded] = app.fetchCalls;
    assert.equal(forwarded.url, 'http://converter.internal/extract');
    assert.equal(forwarded.options.headers['X-Internal-Secret'], 'internal-secret');

    // Draft is sanitised *and* restricted: only the applicant name and gender
    // are offered, so unknown keys, invalid emails and a dob conflict never
    // reach the UI.
    assert.equal(body.draft.fields.name.value, 'MD OMAR FARUK');
    assert.equal(body.draft.fields.unknownField, undefined);
    assert.equal(body.draft.fields.email, undefined, 'invalid email is dropped');
    assert.equal(body.draft.fields.dob, undefined, 'a scan no longer takes the dob');
    assert.deepEqual(Object.keys(body.draft.conflicts), []);

    // Review view carries the customer's current values for comparison.
    const personal = body.review.find((group) => group.id === 'personal');
    const nameField = personal.fields.find((field) => field.key === 'name');
    assert.equal(nameField.currentValue, 'পুরনো নাম');
    assert.equal(nameField.differs, true);

    // Documents themselves are not stored — only metadata + text.
    const extractions = app.client.__tables?.document_extractions || app.raw.__tables?.document_extractions || [];
    if (extractions.length) {
      assert.equal(extractions[0].file_name, 'ssc.png');
      assert.equal(extractions[0].mime_type, 'image/png');
      assert.match(extractions[0].extracted_text, /MD OMAR FARUK/);
    }
  } finally {
    await app.close();
  }
});

test('a broken OCR service is reported with a Bangla operator hint', async () => {
  const app = await boot({
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      async text() {
        return JSON.stringify({ code: 'ocr_unavailable', error: 'Tesseract ben+eng পাওয়া যায়নি' });
      }
    })
  });
  try {
    const { status, body } = await app.upload('user-token');
    assert.equal(status, 503);
    assert.equal(body.code, 'ocr_unavailable');
    assert.match(body.error, /Tesseract/);
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------------------ session
test('sessions are private: another customer sees 404, never the draft', async () => {
  const app = await boot();
  try {
    const { body } = await app.upload('user-token');
    const own = await app.call(`/api/converter/sessions/${body.sessionId}`, { token: 'user-token' });
    assert.equal(own.status, 200);
    assert.equal(own.body.draft.fields.name.value, 'MD OMAR FARUK');

    const stolen = await app.call(`/api/converter/sessions/${body.sessionId}`, { token: 'other-token' });
    assert.equal(stolen.status, 404);
    assert.equal(stolen.body.code, 'session_not_found');

    const unknown = await app.call('/api/converter/sessions/11111111-1111-4111-8111-111111111999', {
      token: 'user-token'
    });
    assert.equal(unknown.status, 404);
  } finally {
    await app.close();
  }
});

test('preview stores the customer edits without touching the profile', async () => {
  const app = await boot();
  try {
    const { body } = await app.upload('user-token');
    const edited = { name: 'MD OMAR FARUK', dob: '2002-05-12', sscYear: '2018', nonsense: 'x' };

    const saved = await app.call(`/api/converter/sessions/${body.sessionId}/preview`, {
      token: 'user-token',
      method: 'PUT',
      body: { approved: edited }
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.approved.nonsense, undefined);

    const profile = (app.raw.__store.tables?.profiles || [])[0];
    assert.equal(profile.full_name, 'পুরনো নাম', 'preview must not write to the profile');
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------------------ confirm
test('confirm merges approved fields and keeps every existing value', async () => {
  const app = await boot();
  try {
    const { body } = await app.upload('user-token');
    // Everything except name/gender is refused, even from a custom client.
    const approved = {
      name: 'MD OMAR FARUK',
      gender: 'Male',
      fatherName: 'MD ABDUL KARIM',
      dob: '2002-05-12',
      sscResultOnly: '5.00',
      extraNotes: '', // blank → must not wipe "আগের নোট"
      unknownField: 'nope'
    };

    const confirmed = await app.call(`/api/converter/sessions/${body.sessionId}/confirm`, {
      token: 'user-token',
      method: 'POST',
      body: { approved }
    });

    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.idempotent, false);
    assert.deepEqual(confirmed.body.applied.sort(), ['gender', 'name']);

    const profile = confirmed.body.profile;
    assert.equal(profile.full_name, 'MD OMAR FARUK');
    assert.equal(profile.gender, 'Male');
    assert.equal(profile.date_of_birth, '1999-01-01', 'a refused dob never overwrites');
    assert.equal(profile.mobile_number, '01700000000', 'untouched columns survive');
    assert.equal(profile.nid_number, '', 'no invented NID');
    assert.equal(profile.application_data.extraNotes, 'আগের নোট', 'blank input never erases data');
    assert.equal(profile.application_data.sscYear, '2015', 'old value kept when not re-approved');
    assert.equal(profile.application_data.fatherName, undefined, 'a scan may not write the father name');
    assert.equal(profile.application_data._docConverter.sessionId, body.sessionId);
  } finally {
    await app.close();
  }
});

test('confirm is idempotent — a second click changes nothing', async () => {
  const app = await boot();
  try {
    const { body } = await app.upload('user-token');
    const approved = { name: 'MD OMAR FARUK' };

    const first = await app.call(`/api/converter/sessions/${body.sessionId}/confirm`, {
      token: 'user-token',
      method: 'POST',
      body: { approved }
    });
    // Change the profile externally, then confirm again: the old session must
    // not overwrite the newer data.
    const row = (app.raw.__store.tables?.profiles || [])[0];
    row.full_name = 'পরিবর্তিত নাম';

    const second = await app.call(`/api/converter/sessions/${body.sessionId}/confirm`, {
      token: 'user-token',
      method: 'POST',
      body: { approved: { name: 'SOMETHING ELSE' } }
    });

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(second.body.idempotent, true);
    assert.equal(row.full_name, 'পরিবর্তিত নাম');
    assert.deepEqual(second.body.applied, ['name'], 'reports the originally applied fields');
  } finally {
    await app.close();
  }
});

test('confirm refuses an empty approval', async () => {
  const app = await boot();
  try {
    const { body } = await app.upload('user-token');
    const { status, body: error } = await app.call(`/api/converter/sessions/${body.sessionId}/confirm`, {
      token: 'user-token',
      method: 'POST',
      body: { approved: {} }
    });
    assert.equal(status, 400);
    assert.equal(error.code, 'nothing_approved');

    const profile = (app.raw.__store.tables?.profiles || [])[0];
    assert.equal(profile.application_data._docConverter, undefined);
  } finally {
    await app.close();
  }
});

test('another customer cannot confirm someone else’s session', async () => {
  const app = await boot();
  try {
    const { body } = await app.upload('user-token');
    const { status } = await app.call(`/api/converter/sessions/${body.sessionId}/confirm`, {
      token: 'other-token',
      method: 'POST',
      body: { approved: { name: 'HACKED' } }
    });
    assert.equal(status, 404);
    assert.equal((app.raw.__store.tables?.profiles || [])[0].full_name, 'পুরনো নাম');
  } finally {
    await app.close();
  }
});

// ------------------------------------------------- before the migration runs
test('works in memory while the session tables do not exist yet', async () => {
  const app = await boot({ brokenTables: true });
  try {
    const extracted = await app.upload('user-token');
    assert.equal(extracted.status, 201);
    assert.equal(extracted.body.storage, 'memory');

    const confirmed = await app.call(`/api/converter/sessions/${extracted.body.sessionId}/confirm`, {
      token: 'user-token',
      method: 'POST',
      body: { approved: { name: 'MD OMAR FARUK', gender: 'Male', sscYear: '2018' } }
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.storage, 'memory');
    assert.equal(confirmed.body.profile.full_name, 'MD OMAR FARUK');
    assert.equal(confirmed.body.profile.gender, 'Male');
    // `sscYear` is outside the whitelist: the session kept it in memory, the
    // profile did not change.
    assert.equal(confirmed.body.profile.application_data.sscYear, '2015');
  } finally {
    await app.close();
  }
});

// -------------------------------------------------------------------- units
test('sanitizeApproved trims, limits and validates field by field', () => {
  const clean = sanitizeApproved({
    name: '  MD   OMAR FARUK  ',
    dob: '12/05/2002',
    email: 'Omar@Example.com',
    gender: 'male',
    nid: '১৯৯০ ১২৩৪ ৫৬৭৮৯',
    sscYear: '2018-extra',
    unknown: 'x'
  });
  assert.equal(clean.name, 'MD OMAR FARUK');
  assert.equal(clean.dob, undefined, 'non-ISO dates are refused, not guessed');
  assert.equal(clean.email, 'omar@example.com');
  assert.equal(clean.gender, 'Male');
  assert.equal(clean.nid, '1990123456789', 'Bangla digits are normalised by the server too');
  assert.equal(clean.sscYear, '2018');
  assert.equal(clean.unknown, undefined);
});

test('sanitizeDraft drops unknown/garbage entries instead of trusting the service', () => {
  const draft = sanitizeDraft({
    fields: {
      name: { value: 'MD OMAR', status: 'found', confidence: 5 },
      dob: { value: 'not-a-date', status: 'found' },
      sscYear: { value: '2018', status: 'weird' },
      evil: { value: 'x', status: 'found' }
    },
    conflicts: { dob: [{ value: '2001-01-01' }, { value: '' }], evil: [] },
    warnings: ['ok']
  });
  assert.equal(draft.fields.name.confidence, 1);
  assert.equal(draft.fields.dob, undefined);
  assert.equal(draft.fields.sscYear.status, 'review');
  assert.equal(draft.fields.evil, undefined);
  assert.deepEqual(draft.conflicts.dob, [{ value: '2001-01-01', source: '' }]);
  assert.equal(draft.conflicts.evil, undefined);
});

test('mergeApprovedProfile never deletes keys it does not own', () => {
  const { applicationData, columns, applied } = mergeApprovedProfile(
    { full_name: 'পুরনো', application_data: { sscYear: '2015', presentVillage: 'ঢাকা' } },
    { name: 'নতুন', sscBoard: 'Dhaka' },
    { sessionId: 's-1' }
  );
  assert.equal(columns.full_name, 'নতুন');
  assert.equal(applicationData.sscYear, '2015');
  assert.equal(applicationData.presentVillage, 'ঢাকা');
  assert.equal(applicationData.sscBoard, 'Dhaka');
  assert.deepEqual(applied, ['name', 'sscBoard']);
  assert.equal(applicationData._docConverter.sessionId, 's-1');
});

test('mergeApprovedProfile writes nothing when everything is blank', () => {
  const result = mergeApprovedProfile({ full_name: 'পুরনো' }, { name: '   ', dob: '' }, {});
  assert.deepEqual(result.applied, []);
  assert.deepEqual(result.columns, {});
  assert.equal(result.applicationData._docConverter, undefined);
});

// ------------------------------------------------------------ diagnostics
test('healthz reports whether the OCR service is reachable', async (t) => {
  const http = require('node:http');
  const fake = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'doc-converter',
          version: 'test',
          engine: { tesseract: true, pymssql: false, problems: [] }
        })
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const port = fake.address().port;

  const app = await boot({ env: { CONVERTER_SERVICE_URL: `http://127.0.0.1:${port}` } });
  t.after(async () => {
    await app.close();
    fake.close();
  });

  const { body } = await app.call('/api/healthz');
  assert.equal(body.checks.converter, true);
  assert.equal(body.converter.enabled, true);
  assert.equal(body.converter.reachable, true);
  assert.equal(body.converter.tesseract, true);
  assert.equal(body.converter.version, 'test');
});

test('healthz marks an unreachable OCR service without failing the site', async () => {
  const app = await boot({ env: { CONVERTER_SERVICE_URL: 'http://127.0.0.1:1' } });
  try {
    const { status, body } = await app.call('/api/healthz');
    assert.equal(body.converter.enabled, true);
    assert.equal(body.converter.reachable, false);
    assert.ok(body.converter.error);
    // The optional converter never degrades the rest of the portal.
    assert.notEqual(status, 500);
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------- drive diagnostics
test('healthz surfaces the live Google Drive status (masked, read-only)', async () => {
  const { createFakeDrive } = require('./helpers/fakeSupabase');
  const drive = createFakeDrive({ configured: true });
  drive.probeDrive = async () => ({
    configured: true,
    reachable: true,
    error: null,
    account: 'om***@gmail.com',
    quota: { limit: 100, usage: 40, free: 60 }
  });

  const app = await boot({ drive });
  try {
    const { body } = await app.call('/api/healthz');
    assert.equal(body.checks.drive, true);
    assert.equal(body.driveStatus.reachable, true);
    assert.equal(body.driveStatus.free, undefined);
    assert.equal(body.driveStatus.account, 'om***@gmail.com');
    assert.equal(body.driveStatus.quota.free, 60);
  } finally {
    await app.close();
  }
});

test('healthz reports an expired Drive token without breaking the site', async () => {
  const { createFakeDrive } = require('./helpers/fakeSupabase');
  const drive = createFakeDrive({ configured: true });
  drive.probeDrive = async () => ({
    configured: true,
    reachable: false,
    error: 'invalid_grant',
    account: null,
    quota: null
  });

  const app = await boot({ drive });
  try {
    const { status, body } = await app.call('/api/healthz');
    assert.equal(body.driveStatus.reachable, false);
    assert.equal(body.driveStatus.error, 'invalid_grant');
    assert.notEqual(status, 500);
  } finally {
    await app.close();
  }
});

test('drive errors keep the machine-readable reason, not just the HTTP status', () => {
  const { describeDriveError } = require('../lib/driveStorage');
  const expired = Object.assign(new Error('invalid_grant'), {
    code: 400,
    response: { status: 400, data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }
  });
  const detail = describeDriveError(expired);
  assert.equal(detail.reason, 'invalid_grant');
  assert.equal(detail.status, 400);
  assert.equal(detail.description, 'Token has been expired or revoked.');
  assert.match(detail.summary, /400 invalid_grant/);

  const quota = Object.assign(new Error('quota'), {
    code: 403,
    response: { status: 403, data: { error: { message: 'The user has exceeded their Drive storage quota' } } }
  });
  assert.match(describeDriveError(quota).reason, /quota/i);

  assert.equal(describeDriveError(new Error('socket hang up')).summary, 'socket hang up');
});
