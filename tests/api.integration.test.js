'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../app');
const { loadConfig } = require('../lib/config');
const { createFakeSupabase, createFakeDrive } = require('./helpers/fakeSupabase');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger;
  }
};

const USERS = {
  'user-token': { id: '11111111-1111-4111-8111-111111111111', email: 'user@example.com' },
  'other-token': { id: '22222222-2222-4222-8222-222222222222', email: 'other@example.com' },
  'admin-token': { id: '33333333-3333-4333-8333-333333333333', email: 'admin@example.com' }
};

function baseTables() {
  return {
    profiles: [
      { id: USERS['user-token'].id, client_code: 'CLIENT-0001', full_name: 'Test User', email: 'user@example.com' },
      { id: USERS['other-token'].id, client_code: 'CLIENT-0002', full_name: 'Other User', email: 'other@example.com' },
      { id: USERS['admin-token'].id, client_code: 'CLIENT-0003', full_name: 'Admin', email: 'admin@example.com' }
    ],
    job_circulars: [
      {
        id: 1,
        title: 'অফিস সহকারী',
        title_en: 'Office Assistant',
        org: 'মন্ত্রণালয়',
        org_en: 'Ministry',
        fee: 99,
        is_active: true,
        official_url: 'https://example.gov.bd'
      },
      { id: 2, title: 'শিক্ষক', title_en: 'Teacher', org: 'শিক্ষা', org_en: 'Education', fee: 149, is_active: true },
      { id: 3, title: 'বন্ধ', title_en: 'Closed', org: 'X', org_en: 'X', fee: 99, is_active: false }
    ],
    service_packages: [
      { id: 10, title: 'সার্ভিস', title_en: 'Service', tier: 'Basic', price: 499, is_active: true, is_available: true }
    ],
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
      },
      {
        id: 2,
        code: 'EXHAUSTED',
        discount_type: 'fixed',
        discount_value: 50,
        min_order_amount: 0,
        usage_limit: 5,
        used_count: 5,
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

function makeConfig(overrides = {}) {
  return loadConfig({
    NODE_ENV: 'test',
    SUPABASE_URL: 'https://test-project.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    CREDENTIAL_ENCRYPTION_KEY: 'c'.repeat(64),
    ADMIN_EMAILS: 'admin@example.com',
    RATE_LIMIT_ENABLED: 'true',
    ...overrides
  });
}

async function boot({ envOverrides = {}, rpcOverrides = {}, driveConfigured = true, driveOverride = null } = {}) {
  const client = createFakeSupabase({
    tables: baseTables(),
    users: USERS,
    rpcHandlers: {
      next_client_code: () => ({ data: 'CLIENT-0009', error: null }),
      next_application_code: () => ({ data: 5, error: null }),
      redeem_promo_code: (args, store) => {
        const promo = (store.tables.promo_codes || []).find((row) => row.code === args.p_code);
        if (!promo) return { data: [{ status: 'invalid' }], error: null };
        if (promo.is_active === false) return { data: [{ status: 'inactive' }], error: null };
        if (Number(promo.usage_limit || 0) > 0 && Number(promo.used_count || 0) >= Number(promo.usage_limit)) {
          return { data: [{ status: 'exhausted' }], error: null };
        }
        const discount =
          promo.discount_type === 'percent'
            ? Math.round((args.p_subtotal * promo.discount_value) / 100)
            : promo.discount_value;
        return {
          data: [
            { status: 'ok', discount_amount: discount, final_amount: args.p_subtotal - discount, redemption_id: 'r1' }
          ],
          error: null
        };
      },
      release_promo_redemption: () => ({ data: true, error: null }),
      ...rpcOverrides
    }
  });

  const config = makeConfig(envOverrides);
  const app = createApp({
    config,
    client,
    drive: driveOverride || createFakeDrive({ configured: driveConfigured }),
    logger: silentLogger
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    client,
    store: client.__store,
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
    request: (path, options = {}) => fetch(`${baseUrl}${path}`, options),
    auth: (token, extra = {}) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra })
  };
}

function orderPayload(overrides = {}) {
  return {
    name: 'Test User',
    phone: '+8801581503522',
    email: 'user@example.com',
    method: 'bKash',
    trxId: 'TRX123456',
    orderType: 'job_bundle',
    items: [{ id: 1, fee: 1, title: 'spoofed' }],
    amount: 1,
    ...overrides
  };
}

// ------------------------------------------------------------------ basics
test('integration: health and public config', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const health = await app.request('/api/healthz');
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.status, 'ok');
  assert.equal(healthBody.checks.supabase, true);

  const config = await app.request('/api/public-config');
  const body = await config.json();
  assert.equal(body.backendReady, true);
  assert.equal(body.requireAuthForOrders, true);
  assert.equal(body.credentialVaultReady, true);
  assert.ok(!JSON.stringify(body).includes('service-role-key'), 'service role key never leaves the server');
});

test('integration: security headers are present', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/public-config');
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.ok(res.headers.get('x-request-id'));
});

test('integration: CORS only reflects allowlisted origins', async (t) => {
  const app = await boot({ envOverrides: { ALLOWED_ORIGIN: 'https://job-sathi.example' } });
  t.after(() => app.close());

  const allowed = await app.request('/api/public-config', { headers: { Origin: 'https://job-sathi.example' } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://job-sathi.example');

  const blocked = await app.request('/api/public-config', { headers: { Origin: 'https://evil.example' } });
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);
});

test('integration: static allowlist blocks server files but serves public pages', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const index = await app.request('/');
  assert.equal(index.status, 200);

  for (const blockedPath of ['/.env', '/server.js', '/lib/config.js', '/supabase/migrations/x.sql', '/package.json']) {
    const res = await app.request(blockedPath);
    assert.equal(res.status, 404, `${blockedPath} must not be served`);
  }

  for (const publicPath of ['/privacy.html', '/terms.html', '/js/shared.js', '/style.css', '/script.js']) {
    const res = await app.request(publicPath);
    assert.equal(res.status, 200, `${publicPath} must be served`);
  }

  const traversal = await app.request('/js/../.env');
  assert.equal(traversal.status, 404);
});

// ------------------------------------------------------------------ orders
test('integration: order creation requires authentication by default', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(orderPayload())
  });
  assert.equal(res.status, 401);
  assert.equal(app.store.tables.payment_orders.length, 0);
});

test('integration: server prices the order and ignores client amounts', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(
      orderPayload({
        items: [
          { id: 1, fee: 1 },
          { id: 2, fee: 1 }
        ],
        amount: 1
      })
    )
  });

  assert.equal(res.status, 201);
  const body = await res.json();
  assert.match(body.order.order_id, /^JS-\d{4}-[0-9A-F]{10}$/, 'order id is server generated with crypto entropy');
  assert.equal(body.order.amount, 248, 'fees come from job_circulars (99 + 149)');
  assert.deepEqual(
    body.order.items.map((item) => item.fee),
    [99, 149]
  );
  assert.equal(body.order.payment_status, 'Pending');
  assert.equal(app.store.tables.payment_orders[0].user_id, USERS['user-token'].id);
  assert.ok(app.store.tables.job_applications.length === 2, 'one tracking row per item');
  assert.ok(app.store.tables.notifications.length === 1, 'customer notified');
});

test('integration: unknown or inactive items are rejected', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const unknown = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload({ items: [{ id: 999, fee: 1 }] }))
  });
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).code, 'item_unavailable');

  const inactive = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload({ items: [{ id: 3 }] }))
  });
  assert.equal(inactive.status, 400);
  assert.equal(app.store.tables.payment_orders.length, 0);
});

test('integration: digital service orders require a real package', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const invalid = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload({ orderType: 'digital_service', serviceId: 999, items: [], amount: undefined }))
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 'service_unavailable');

  const valid = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload({ orderType: 'digital_service', serviceId: 10, items: [], amount: 1 }))
  });
  assert.equal(valid.status, 201);
  assert.equal((await valid.json()).order.amount, 499, 'service price comes from the database');
});

test('integration: idempotency key returns the original order instead of duplicating', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const headers = app.auth('user-token', { 'Idempotency-Key': 'checkout-abc-123' });
  const first = await app.request('/api/orders', { method: 'POST', headers, body: JSON.stringify(orderPayload()) });
  const firstBody = await first.json();
  assert.equal(first.status, 201);

  const second = await app.request('/api/orders', { method: 'POST', headers, body: JSON.stringify(orderPayload()) });
  const secondBody = await second.json();

  assert.equal(second.status, 200);
  assert.equal(secondBody.idempotent, true);
  assert.equal(secondBody.order.order_id, firstBody.order.order_id);
  assert.equal(app.store.tables.payment_orders.length, 1, 'no duplicate order rows');
});

test('integration: an existing order is never overwritten', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const first = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload())
  });
  const created = (await first.json()).order;

  const second = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('other-token'),
    body: JSON.stringify(orderPayload({ email: 'other@example.com', trxId: 'TRX999999' }))
  });
  assert.equal(second.status, 201);

  const stored = app.store.tables.payment_orders.find((row) => row.order_id === created.order_id);
  assert.equal(stored.user_id, USERS['user-token'].id, 'first owner keeps the order');
  assert.equal(stored.amount, created.amount);
  assert.equal(app.store.tables.payment_orders.length, 2);
});

test('integration: duplicate transaction ids are rejected with 409', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const first = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload())
  });
  assert.equal(first.status, 201);

  const duplicate = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('other-token'),
    body: JSON.stringify(orderPayload({ email: 'other@example.com', trxId: 'trx123456 ' }))
  });

  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, 'duplicate_trx');
  assert.equal(app.store.tables.payment_orders.length, 1);
});

test('integration: invalid payment fields are rejected', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const badMethod = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload({ method: 'PayPal' }))
  });
  assert.equal(badMethod.status, 400);

  const badEmail = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload({ email: 'nope' }))
  });
  assert.equal(badEmail.status, 400);

  const badTrx = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload({ trxId: '%' }))
  });
  assert.equal(badTrx.status, 400);
});

test('integration: per-user pending-order cap is enforced', async (t) => {
  const app = await boot({ envOverrides: { MAX_PENDING_ORDERS_PER_USER: '1' } });
  t.after(() => app.close());

  const first = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload())
  });
  assert.equal(first.status, 201);

  const second = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload({ trxId: 'TRX222222' }))
  });
  assert.equal(second.status, 429);
  assert.equal((await second.json()).code, 'too_many_pending_orders');
});

test('integration: guest ordering can be enabled explicitly and stays rate limited', async (t) => {
  const app = await boot({ envOverrides: { REQUIRE_AUTH_FOR_ORDERS: 'false' } });
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(orderPayload())
  });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).order.user_id ?? null, null);
});

test('integration: customers only see their own orders', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload())
  });
  await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('other-token'),
    body: JSON.stringify(orderPayload({ email: 'other@example.com', trxId: 'TRX777777' }))
  });

  const mine = await (await app.request('/api/orders', { headers: app.auth('user-token') })).json();
  assert.equal(mine.orders.length, 1);
  assert.equal(mine.orders[0].user_id, USERS['user-token'].id);
  assert.ok(mine.orders[0].applications.length >= 1);
  assert.ok(mine.orders[0].progress);
});

// ------------------------------------------------------------------- promo
test('integration: promo validation uses server-side pricing', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/promo/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'SAVE10', orderType: 'job_bundle', items: [{ id: 1, fee: 1 }], amount: 1 })
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.valid, true);
  assert.equal(body.originalAmount, 99, 'client amount ignored');
  assert.equal(body.discountAmount, 10);
  assert.equal(body.finalAmount, 89);
});

test('integration: exhausted promo codes are refused', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/promo/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'EXHAUSTED', amount: 500 })
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).valid, false);
});

test('integration: promo endpoint is rate limited', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  let lastStatus = 0;
  for (let i = 0; i < 32; i += 1) {
    const res = await app.request('/api/promo/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'UNKNOWN', amount: 100 })
    });
    lastStatus = res.status;
    if (lastStatus === 429) break;
  }
  assert.equal(lastStatus, 429);
});

test('integration: order with promo applies the atomic discount', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload({ promoCode: 'save10', items: [{ id: 1 }] }))
  });

  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.order.original_amount, 99);
  assert.equal(body.order.discount_amount, 10);
  assert.equal(body.order.amount, 89);
  assert.equal(body.order.promo_code, 'SAVE10');
});

// -------------------------------------------------------------- admin area
test('integration: admin endpoints reject normal users', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/admin/orders', { headers: app.auth('user-token') });
  assert.equal(res.status, 403);

  const anonymous = await app.request('/api/admin/orders');
  assert.equal(anonymous.status, 401);
});

test('integration: admin can update status and the change is audited', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload())
  });
  const orderId = app.store.tables.payment_orders[0].order_id;

  const res = await app.request(`/api/admin/orders/${orderId}`, {
    method: 'PATCH',
    headers: app.auth('admin-token'),
    body: JSON.stringify({ payment_status: 'Verified', work_status: 'In Progress', admin_notes: 'checked' })
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.order.payment_status, 'Verified');

  assert.equal(app.store.tables.admin_activity_logs.length, 1);
  const log = app.store.tables.admin_activity_logs[0];
  assert.equal(log.action, 'order_status_update');
  assert.equal(log.admin_user, 'admin@example.com');
  assert.equal(log.details.after.payment_status, 'Verified');
});

test('integration: invalid admin status values are rejected', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload())
  });
  const orderId = app.store.tables.payment_orders[0].order_id;

  const res = await app.request(`/api/admin/orders/${orderId}`, {
    method: 'PATCH',
    headers: app.auth('admin-token'),
    body: JSON.stringify({ payment_status: 'TotallyPaid' })
  });
  assert.equal(res.status, 400);
  assert.equal(app.store.tables.payment_orders[0].payment_status, 'Pending');
});

// ------------------------------------------------------------- dashboard
test('integration: notifications are returned with canonical fields', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload())
  });

  const res = await app.request('/api/dashboard-summary', { headers: app.auth('user-token') });
  const body = await res.json();

  assert.equal(body.unreadNotifications, 1);
  const notification = body.notifications[0];
  assert.ok(notification.title, 'title is populated');
  assert.ok(notification.message, 'message is populated');
  assert.match(notification.order_id, /^JS-/);
  assert.equal(notification.related_order_id, notification.order_id, 'legacy alias kept');
  assert.equal(notification.title_bn, notification.title);
});

test('integration: mark-all-read clears the unread count', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload())
  });
  await app.request('/api/notifications/all/read', { method: 'PATCH', headers: app.auth('user-token') });

  const res = await app.request('/api/dashboard-summary', { headers: app.auth('user-token') });
  assert.equal((await res.json()).unreadNotifications, 0);
});

// ------------------------------------------------------------- credentials
test('integration: credentials require a fresh reveal token', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  app.store.tables.application_deliveries.push({
    id: 'd1',
    application_id: 'app-1',
    user_id: USERS['user-token'].id,
    portal_url: 'https://portal.example',
    app_user_id: 'user-9',
    has_pin: true
  });

  const withoutToken = await app.request('/api/applications/app-1/credentials', { headers: app.auth('user-token') });
  assert.equal(withoutToken.status, 403);

  const tokenRes = await app.request('/api/applications/app-1/credentials/reveal-token', {
    method: 'POST',
    headers: app.auth('user-token')
  });
  assert.equal(tokenRes.status, 200);
  const { token } = await tokenRes.json();

  const reveal = await app.request(`/api/applications/app-1/credentials?token=${encodeURIComponent(token)}`, {
    headers: app.auth('user-token')
  });
  assert.equal(reveal.status, 200);

  const replay = await app.request(`/api/applications/app-1/credentials?token=${encodeURIComponent(token)}`, {
    headers: app.auth('user-token')
  });
  assert.equal(replay.status, 403, 'tokens are single use');

  const logs = app.store.tables.credential_access_logs || [];
  assert.ok(!logs.length || logs.some((row) => row.action === 'reveal_success'));
});

test('integration: other users cannot request reveal tokens for someone else', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  app.store.tables.application_deliveries.push({
    id: 'd2',
    application_id: 'app-2',
    user_id: USERS['user-token'].id,
    has_pin: true
  });

  const res = await app.request('/api/applications/app-2/credentials/reveal-token', {
    method: 'POST',
    headers: app.auth('other-token')
  });
  assert.equal(res.status, 404);
});

// ---------------------------------------------------------------- uploads
test('integration: uploads reject spoofed files and accept valid ones', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const fakePdf = new FormData();
  fakePdf.append('doc_type', 'educational_certificate');
  fakePdf.append('file', new Blob(['<html><script>alert(1)</script>'], { type: 'application/pdf' }), 'cert.pdf');

  const rejected = await app.request('/api/documents', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-token' },
    body: fakePdf
  });
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /does not match|extension|type/i);

  const validPdf = new FormData();
  validPdf.append('doc_type', 'educational_certificate');
  validPdf.append('file', new Blob(['%PDF-1.7\nbody'], { type: 'application/pdf' }), 'cert.pdf');

  const accepted = await app.request('/api/documents', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-token' },
    body: validPdf
  });
  assert.equal(accepted.status, 201);
  const doc = (await accepted.json()).document;
  assert.ok(doc.id);
  assert.equal(doc.doc_type, 'educational_certificate');
});

test('integration: a Drive failure answers with a specific code, not a generic 500', async (t) => {
  const failedDrive = {
    isDriveConfigured: () => true,
    async ensureClientFolders() {
      return { rootFolderId: 'root', photoFolderId: 'photo', docsFolderId: 'docs' };
    },
    async uploadBufferToDrive() {
      const error = new Error('invalid_grant: Token has been expired or revoked.');
      error.code = 400;
      throw error;
    }
  };
  const app = await boot({ driveOverride: failedDrive });
  t.after(() => app.close());

  const form = new FormData();
  form.append('doc_type', 'profile_photo');
  // Real JPEG magic bytes — the router checks the bytes, not the MIME header.
  form.append(
    'file',
    new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])], { type: 'image/jpeg' }),
    'photo.jpg'
  );

  const res = await app.request('/api/documents', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-token' },
    body: form
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.code, 'drive_upload_failed');
  assert.ok(body.requestId, 'request id lets the operator find the real reason in the logs');
  assert.doesNotMatch(body.error, /invalid_grant/, 'Google error text is not leaked');
});

test('integration: document linkage to a foreign order is rejected', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const form = new FormData();
  form.append('doc_type', 'other_document');
  form.append('order_id', 'JS-2026-DEADBEEF01');
  form.append('file', new Blob(['%PDF-1.7\nbody'], { type: 'application/pdf' }), 'doc.pdf');

  const res = await app.request('/api/documents', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-token' },
    body: form
  });
  assert.equal(res.status, 400);
});

// ------------------------------------------------------------ reviews (H7)
test('integration: reviews require a verified, completed order and stay unapproved', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload())
  });
  const orderId = app.store.tables.payment_orders[0].order_id;

  const early = await app.request('/api/reviews', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify({ orderId, rating: 5, comment: 'great' })
  });
  assert.equal(early.status, 400, 'cannot review an unverified order');

  const stored = app.store.tables.payment_orders[0];
  stored.work_status = 'Completed';
  stored.payment_status = 'Verified';

  const ok = await app.request('/api/reviews', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify({ orderId, rating: 5, comment: 'great service' })
  });
  assert.equal(ok.status, 201);
  const body = await ok.json();
  assert.equal(body.pendingModeration, true);
  assert.equal(app.store.tables.service_reviews[0].is_approved, false, 'moderation required before publication');
});

// ------------------------------------------------------- sheets integration
function fakeSheets(overrides = {}) {
  return {
    calls: [],
    isSheetsConfigured: () => true,
    async appendOrderToSheet(order) {
      this.calls.push({ op: 'append', orderId: order.order_id });
      if (overrides.appendError) throw new Error(overrides.appendError);
      return true;
    },
    async updateSheetOrderStatus() {
      return true;
    },
    async fetchSheetOrderStatuses() {
      return (
        overrides.syncResult || {
          ok: true,
          map: {},
          headerCheck: { ok: true, missing: [], unexpected: [], misordered: false },
          rowCount: 0
        }
      );
    }
  };
}

async function bootWithSheets(sheets, envOverrides = {}) {
  const client = createFakeSupabase({
    tables: baseTables(),
    users: USERS,
    rpcHandlers: {
      next_client_code: () => ({ data: 'CLIENT-0009', error: null }),
      next_application_code: () => ({ data: 5, error: null }),
      redeem_promo_code: () => ({ data: [{ status: 'ok', discount_amount: 0, final_amount: 99 }], error: null }),
      release_promo_redemption: () => ({ data: true, error: null })
    }
  });
  const config = makeConfig({ ENABLE_GOOGLE_SHEETS: 'true', GOOGLE_SHEET_ID: 'sheet-123', ...envOverrides });
  const app = createApp({ config, client, drive: createFakeDrive(), sheets, logger: silentLogger });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return {
    store: client.__store,
    close: () => new Promise((resolve) => server.close(resolve)),
    request: (path, options = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options),
    auth: (token, extra = {}) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra })
  };
}

test('integration: sheet mirror runs on creation but never blocks the order', async (t) => {
  const sheets = fakeSheets({ appendError: 'quota exceeded' });
  const app = await bootWithSheets(sheets);
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload())
  });

  assert.equal(res.status, 201, 'order is created even when Sheets fails');
  const body = await res.json();
  assert.equal(body.syncedToSheet, false);
  assert.equal(sheets.calls.length, 1);
  assert.equal(app.store.tables.payment_orders[0].sheet_sync_status, 'failed');
});

test('integration: sheet mirror success is recorded', async (t) => {
  const sheets = fakeSheets();
  const app = await bootWithSheets(sheets);
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: app.auth('user-token'),
    body: JSON.stringify(orderPayload())
  });
  const body = await res.json();

  assert.equal(res.status, 201);
  assert.equal(body.syncedToSheet, true);
  assert.equal(app.store.tables.payment_orders[0].sheet_sync_status, 'synced');
  assert.ok(app.store.tables.google_sheets_sync_logs.length >= 1);
});

test('integration: admin sheet sync is blocked when headers do not match', async (t) => {
  const sheets = fakeSheets({
    syncResult: {
      ok: false,
      reason: 'header_mismatch',
      map: {},
      headerCheck: { ok: false, missing: ['Work Status'], unexpected: ['Status'], misordered: true, headers: [] },
      rowCount: 0
    }
  });
  const app = await bootWithSheets(sheets);
  t.after(() => app.close());

  const res = await app.request('/api/admin/sheets/sync', { method: 'POST', headers: app.auth('admin-token') });
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.reason, 'header_mismatch');
  assert.equal(app.store.tables.payment_orders.length, 0, 'no statuses imported');
});

test('integration: admin sheet sync imports statuses and audits the run', async (t) => {
  const sheets = fakeSheets({
    syncResult: {
      ok: true,
      map: {},
      headerCheck: { ok: true, missing: [], unexpected: [], misordered: false, headers: [] },
      rowCount: 0
    }
  });
  const app = await bootWithSheets(sheets);
  t.after(() => app.close());

  const res = await app.request('/api/admin/sheets/sync', { method: 'POST', headers: app.auth('admin-token') });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.synced, true);
  assert.ok(app.store.tables.admin_activity_logs.some((log) => log.action === 'sheets_sync'));
});

// ------------------------------------------------------------- error shape
test('integration: internal errors never leak database messages', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  // Force a database failure on every access to payment_orders, including
  // chained builder calls.
  const originalFrom = app.client.from.bind(app.client);
  function wrap(builder) {
    return new Proxy(builder, {
      get(target, prop) {
        if (prop === 'then') {
          return (resolve) =>
            resolve({ data: null, error: { message: 'connection to database failed at 10.0.0.5', code: 'XX000' } });
        }
        const value = target[prop];
        if (typeof value === 'function') {
          return (...args) => {
            const result = value.apply(target, args);
            return result && typeof result === 'object' && typeof result.then === 'function' ? wrap(result) : result;
          };
        }
        return value;
      }
    });
  }
  app.client.from = (table) => (table === 'payment_orders' ? wrap(originalFrom(table)) : originalFrom(table));

  const res = await app.request('/api/orders', { headers: app.auth('user-token') });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.ok(!String(body.error).includes('10.0.0.5'), 'raw driver message hidden');
  assert.equal(body.code, 'internal_error');
  assert.ok(body.requestId);
});

test('integration: unknown API route returns JSON 404', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/does-not-exist');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'not_found');
});

test('integration: malformed JSON is rejected cleanly', async (t) => {
  const app = await boot();
  t.after(() => app.close());

  const res = await app.request('/api/orders', {
    method: 'POST',
    headers: { ...app.auth('user-token'), 'Content-Type': 'application/json' },
    body: '{not json'
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'invalid_json');
});
