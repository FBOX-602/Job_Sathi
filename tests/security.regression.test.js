'use strict';

/**
 * Second-pass security regression tests.
 *
 * These target the defects found while auditing the first remediation pass —
 * each test fails against the pre-audit implementation:
 *   1. promo redemption ran before the order row existed (FK violation in real DBs)
 *   2. per-phone order caps compared raw strings, so +880/0 formats bypassed them
 *   3. GET /api/orders could not be proven read-only
 *   4. same-origin guard rejected an unlisted production host
 *   5. account deletion destroyed rows before the irreversible auth deletion
 *   6. profile-photo replacement was blocked by the document quota
 *   7. review moderation endpoint was untested
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../app');
const { loadConfig } = require('../lib/config');
const { createFakeSupabase, createFakeDrive } = require('./helpers/fakeSupabase');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return silentLogger; } };

const USERS = {
  'user-token': { id: '11111111-1111-4111-8111-111111111111', email: 'user@example.com' },
  'other-token': { id: '22222222-2222-4222-8222-222222222222', email: 'other@example.com' },
  'admin-token': { id: '33333333-3333-4333-8333-333333333333', email: 'admin@example.com' }
};

function tables() {
  return {
    profiles: [
      { id: USERS['user-token'].id, client_code: 'CLIENT-0001', full_name: 'Test User', email: 'user@example.com' },
      { id: USERS['other-token'].id, client_code: 'CLIENT-0002', full_name: 'Other', email: 'other@example.com' },
      { id: USERS['admin-token'].id, client_code: 'CLIENT-0003', full_name: 'Admin', email: 'admin@example.com' }
    ],
    job_circulars: [
      { id: 1, title: 'Job A', title_en: 'Job A', org: 'Org', org_en: 'Org', fee: 99, is_active: true },
      { id: 2, title: 'Job B', title_en: 'Job B', org: 'Org', org_en: 'Org', fee: 149, is_active: true }
    ],
    service_packages: [],
    promo_codes: [
      {
        id: 1,
        code: 'SAVE10',
        discount_type: 'percent',
        discount_value: 10,
        max_discount: null,
        min_order_amount: 0,
        usage_limit: null,
        used_count: 0,
        is_active: true,
        expires_at: null
      }
    ],
    payment_orders: [],
    job_applications: [],
    application_status_history: [],
    notifications: [],
    client_documents: [],
    service_reviews: [],
    application_deliveries: [],
    admin_activity_logs: [],
    admin_users: [],
    document_slots: []
  };
}

/**
 * `redeem_promo_code` stub that simulates the REAL foreign key
 * promo_redemptions.order_id → payment_orders.order_id.
 */
function fkEnforcingRpc(behaviour = 'ok') {
  return (args, store) => {
    if (behaviour === 'exhausted') return { data: [{ status: 'exhausted' }], error: null };

    const orderExists = store.tables.payment_orders.some((row) => row.order_id === args.p_order_id);
    if (!orderExists) {
      return {
        data: null,
        error: {
          code: '23503',
          message:
            'insert or update on table "promo_redemptions" violates foreign key constraint "promo_redemptions_order_id_fkey"',
          details: 'Key (order_id) is not present in table "payment_orders".'
        }
      };
    }

    const discount = Math.round((args.p_subtotal * 10) / 100);
    return {
      data: [{ status: 'ok', discount_amount: discount, final_amount: args.p_subtotal - discount, redemption_id: 'r1' }],
      error: null
    };
  };
}

async function boot({ envOverrides = {}, rpc = fkEnforcingRpc() } = {}) {
  const client = createFakeSupabase({
    tables: tables(),
    users: USERS,
    rpcHandlers: {
      next_client_code: () => ({ data: 'CLIENT-0009', error: null }),
      next_application_code: () => ({ data: 5, error: null }),
      redeem_promo_code: rpc,
      release_promo_redemption: () => ({ data: true, error: null })
    }
  });

  const config = loadConfig({
    NODE_ENV: 'test',
    SUPABASE_URL: 'https://test-project.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    CREDENTIAL_ENCRYPTION_KEY: 'c'.repeat(64),
    ADMIN_EMAILS: 'admin@example.com',
    RATE_LIMIT_ENABLED: 'true',
    ...envOverrides
  });

  const drive = createFakeDrive();
  const app = createApp({ config, client, drive, logger: silentLogger });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const origin = `http://127.0.0.1:${server.address().port}`;

  return {
    client,
    drive,
    origin,
    store: client.__store,
    close: () => new Promise((resolve) => server.close(resolve)),
    request: (path, options = {}) => fetch(`${origin}${path}`, options),
    auth: (token, extra = {}) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra })
  };
}

function orderBody(overrides = {}) {
  return {
    name: 'Test User',
    phone: '+8801581503522',
    email: 'user@example.com',
    method: 'bKash',
    trxId: 'TRXABC123',
    orderType: 'job_bundle',
    items: [{ id: 1 }],
    promoCode: '',
    ...overrides
  };
}

// ---------------------------------------------------------------- 1. promo/FK
test('regression: promo redemption happens AFTER the order row exists (FK safe)', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderBody({ promoCode: 'SAVE10' }))
  });

  const text = await res.text();
  assert.equal(res.status, 201, `promo order must succeed, got ${res.status}: ${text}`);

  const body = JSON.parse(text);
  assert.equal(body.order.amount, 89, 'discount applied from the atomic path');
  assert.equal(body.order.original_amount, 99);
  assert.equal(app.store.tables.payment_orders.length, 1);

  // The order existed before the RPC ran, so the FK stub was satisfied.
  const orderId = app.store.tables.payment_orders[0].order_id;
  assert.equal(body.order.order_id, orderId);
});

test('regression: a promo that cannot be reserved rolls the order back', async (t) => {
  const app = await boot({ rpc: fkEnforcingRpc('exhausted') });
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderBody({ promoCode: 'SAVE10' }))
  });

  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, 'promo_exhausted');
  assert.equal(app.store.tables.payment_orders.length, 0, 'no orphan order is left behind');
  assert.equal(app.store.tables.job_applications.length, 0, 'no application rows are created');
  assert.equal(app.store.tables.notifications.length, 0, 'no notification is sent');
});

// ------------------------------------------------------------- 2. phone caps
test('regression: per-phone cap treats +880 and 0 prefixes as the same number', async (t) => {
  const app = await boot({ envOverrides: { MAX_ORDERS_PER_PHONE_PER_DAY: '1' } });
  t.after(() => app.close());

  const first = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderBody({ phone: '+880 1581-503522' }))
  });
  assert.equal(first.status, 201);

  const second = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('other-token'),
    body: JSON.stringify(orderBody({ phone: '01581503522', email: 'other@example.com', trxId: 'TRXOTHER1' }))
  });

  assert.equal(second.status, 429, 'reformatted phone must not bypass the daily cap');
  assert.equal((await second.json()).code, 'phone_limit');
});

test('regression: different phone numbers are not affected by the cap', async (t) => {
  const app = await boot({ envOverrides: { MAX_ORDERS_PER_PHONE_PER_DAY: '1' } });
  t.after(() => app.close());

  await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderBody({ phone: '01711111111' }))
  });

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('other-token'),
    body: JSON.stringify(orderBody({ phone: '01822222222', email: 'other@example.com', trxId: 'TRXOTHER2' }))
  });
  assert.equal(res.status, 201);
});

// --------------------------------------------------------- 3. read-only GET
test('regression: GET /api/orders never mutates the database', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderBody())
  });

  app.store.calls.length = 0;
  const res = await app.request('/api/orders', { headers: app.auth('user-token') });
  assert.equal(res.status, 200);

  const writes = app.store.calls.filter(
    (call) => ['insert', 'update', 'upsert', 'delete'].includes(call.action) && call.table !== 'admin_activity_logs'
  );
  assert.deepEqual(writes, [], `GET must be read-only, found: ${JSON.stringify(writes)}`);
});

// ------------------------------------------------------- 4. same-origin guard
test('regression: same-origin POST works even when ALLOWED_ORIGIN lists another domain', async (t) => {
  const app = await boot({ envOverrides: { ALLOWED_ORIGIN: 'https://some-other-domain.example' } });
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token', { Origin: app.origin }),
    body: JSON.stringify(orderBody())
  });

  assert.equal(res.status, 201, `same-origin must not be blocked, got ${res.status}`);
});

test('regression: same-origin through the reverse proxy (x-forwarded-*) is accepted', async (t) => {
  const app = await boot({ envOverrides: { ALLOWED_ORIGIN: 'https://job-sathi.example' } });
  t.after(() => app.close());

  // This is the preview/custom-domain case: the browser talks to
  // https://proxy.example, which forwards to this server. The Origin never
  // appears in ALLOWED_ORIGIN, but it is the same origin the client used.
  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token', {
      Origin: 'https://proxy.example',
      'X-Forwarded-Host': 'proxy.example',
      'X-Forwarded-Proto': 'https'
    }),
    body: JSON.stringify(orderBody())
  });

  assert.equal(res.status, 201, `proxied same-origin POST must be accepted, got ${res.status}`);
});

test('regression: foreign origins are still rejected for mutations', async (t) => {
  const app = await boot({ envOverrides: { ALLOWED_ORIGIN: 'https://job-sathi.example' } });
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token', { Origin: 'https://evil.example' }),
    body: JSON.stringify(orderBody())
  });

  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, 'csrf_origin');
  assert.equal(app.store.tables.payment_orders.length, 0);
});

// --------------------------------------------------- 5. account deletion flow
test('regression: account deletion needs explicit confirmation', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/account', {
    method: 'DELETE',
    headers: app.auth('user-token'),
    body: JSON.stringify({ confirmation: 'yes' })
  });

  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'confirmation_required');
  assert.ok(
    !app.store.calls.some((call) => call.table === 'auth.users' && call.action === 'delete'),
    'auth user must not be touched without confirmation'
  );
});

test('regression: account deletion removes files and the login, keeping the account deletable on retry', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  app.store.tables.client_documents.push({
    id: '44444444-4444-4444-8444-444444444444',
    user_id: USERS['user-token'].id,
    doc_type: 'other_document',
    drive_file_id: 'drive-1',
    file_name: 'a.pdf',
    mime_type: 'application/pdf',
    file_size: 10
  });

  const res = await app.request('/api/account', {
    method: 'DELETE',
    headers: app.auth('user-token'),
    body: JSON.stringify({ confirmation: 'DELETE' })
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.deleted, true);
  assert.equal(body.documentsRemoved, 1);

  const authDelete = app.store.calls.filter((call) => call.table === 'auth.users' && call.action === 'delete');
  assert.equal(authDelete.length, 1, 'login is deleted exactly once');
});

test('regression: account deletion aborts without data loss if the login cannot be deleted', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  app.client.auth.admin.deleteUser = async () => ({ data: null, error: { message: 'admin api unavailable' } });

  const before = app.store.tables.client_documents.length;
  const res = await app.request('/api/account', {
    method: 'DELETE',
    headers: app.auth('user-token'),
    body: JSON.stringify({ confirmation: 'DELETE' })
  });

  assert.equal(res.status, 500);
  assert.equal(app.store.tables.client_documents.length, before, 'documents are not deleted before the login');
  assert.ok(app.store.tables.profiles.some((row) => row.id === USERS['user-token'].id), 'profile is preserved for retry');
});

// --------------------------------------------------- 6. profile photo vs quota
test('regression: replacing a profile photo is not blocked by the document quota', async (t) => {
  const app = await boot({ envOverrides: { MAX_DOCUMENTS_PER_USER: '1' } });
  t.after(() => app.close());

  app.store.tables.client_documents.push({
    id: '55555555-5555-4555-8555-555555555555',
    user_id: USERS['user-token'].id,
    doc_type: 'profile_photo',
    drive_file_id: 'photo-1',
    file_name: 'me.jpg',
    mime_type: 'image/jpeg',
    file_size: 10
  });

  const form = new FormData();
  form.append('doc_type', 'profile_photo');
  form.append('file', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])], { type: 'image/jpeg' }), 'me.jpg');

  const res = await app.request('/api/documents', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-token' },
    body: form
  });

  assert.equal(res.status, 200, 'photo replacement should succeed at the quota limit');
});

test('regression: a new document is still refused at the quota limit', async (t) => {
  const app = await boot({ envOverrides: { MAX_DOCUMENTS_PER_USER: '1' } });
  t.after(() => app.close());

  app.store.tables.client_documents.push({
    id: '66666666-6666-4666-8666-666666666666',
    user_id: USERS['user-token'].id,
    doc_type: 'other_document',
    drive_file_id: 'doc-1',
    file_name: 'a.pdf',
    mime_type: 'application/pdf',
    file_size: 10
  });

  const form = new FormData();
  form.append('doc_type', 'educational_certificate');
  form.append('file', new Blob(['%PDF-1.7\nx'], { type: 'application/pdf' }), 'cert.pdf');

  const res = await app.request('/api/documents', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-token' },
    body: form
  });

  assert.equal(res.status, 429);
  assert.equal((await res.json()).code, 'quota_exceeded');
});

// ------------------------------------------------------- 7. review moderation
test('regression: reviews stay hidden until an admin approves them', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderBody())
  });
  const orderId = app.store.tables.payment_orders[0].order_id;

  const stored = app.store.tables.payment_orders[0];
  stored.work_status = 'Completed';
  stored.payment_status = 'Verified';

  const created = await app.request('/api/reviews', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify({ orderId, rating: 5, comment: 'Excellent' })
  });
  assert.equal(created.status, 201);

  const publicBefore = await (await app.request('/api/reviews')).json();
  assert.equal(publicBefore.reviews.length, 0, 'pending review is not public');

  const forbidden = await app.request('/api/admin/reviews', { headers: app.auth('user-token') });
  assert.equal(forbidden.status, 403, 'customers cannot moderate');

  const reviewId = app.store.tables.service_reviews[0].id;
  const approve = await app.request(`/api/admin/reviews/${reviewId}`, {
    method: 'PATCH',
    headers: app.auth('admin-token'),
    body: JSON.stringify({ is_approved: true, admin_reply: 'Thank you!' })
  });
  assert.equal(approve.status, 200);

  const publicAfter = await (await app.request('/api/reviews')).json();
  assert.equal(publicAfter.reviews.length, 1);
  assert.equal(publicAfter.reviews[0].admin_reply, 'Thank you!');
  assert.ok(
    app.store.tables.admin_activity_logs.some((log) => log.action === 'review_moderation'),
    'moderation is audited'
  );
});

// --------------------------------------------------------- 8. idempotency key
test('regression: a replayed Idempotency-Key never creates a second order', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const headers = app.auth('user-token', { 'Idempotency-Key': 'checkout-stable-key-1' });
  const body = JSON.stringify(orderBody());

  const first = await app.request('/api/orders', { method: 'POST', headers, body });
  const second = await app.request('/api/orders', { method: 'POST', headers, body });
  const third = await app.request('/api/orders', { method: 'POST', headers, body });

  const ids = [first, second, third].map(async (res) => (await res.json()).order.order_id);
  const resolved = await Promise.all(ids);

  assert.equal(new Set(resolved).size, 1, 'all attempts resolve to the same order');
  assert.equal(app.store.tables.payment_orders.length, 1);
  assert.equal(second.status, 200);
  assert.equal(third.status, 200);
});

// ------------------------------------------------------- 9. business failures
test('regression: rejected orders create no side effects', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderBody({ items: [{ id: 999 }] }))
  });

  assert.equal(res.status, 400);
  assert.equal(app.store.tables.payment_orders.length, 0);
  assert.equal(app.store.tables.job_applications.length, 0);
  assert.equal(app.store.tables.notifications.length, 0);
});
