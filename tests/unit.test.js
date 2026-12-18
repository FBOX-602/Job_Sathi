'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { loadConfig, validateConfig, assertConfig, isHexKey } = require('../lib/config');
const validation = require('../lib/validation');
const { generateOrderId, isValidOrderId, generateApplicationCode } = require('../lib/orderId');
const { resolveOrderPricing, normalizeItems } = require('../lib/pricing');
const { computeDiscount, assertPromoUsable, validatePromo, MESSAGES } = require('../lib/promo');
const { createRateLimiter, MemoryStore } = require('../lib/rateLimit');
const { serializeNotification, serializeNotifications, countUnread } = require('../lib/notifications');
const uploads = require('../lib/uploads');
const { encryptSecret, decryptSecret, isCredentialCryptoConfigured } = require('../lib/credentialCrypto');
const { validateHeaders, EXPECTED_HEADERS } = require('../lib/sheetsStorage');
const { RevealTokenStore } = require('../lib/revealTokens');
const { AppError } = require('../lib/errors');

const BASE_ENV = {
  NODE_ENV: 'test',
  SUPABASE_URL: 'https://example-project.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
  CREDENTIAL_ENCRYPTION_KEY: 'a'.repeat(64),
  ADMIN_EMAILS: 'admin@example.com'
};

// ------------------------------------------------------------------ config
test('config: loads defaults without hardcoded production identifiers', () => {
  const config = loadConfig({});
  assert.equal(config.supabase.url, '');
  assert.equal(config.sheets.spreadsheetId, '');
  assert.equal(config.orders.requireAuth, true);
  assert.equal(config.uploads.maxDocumentsPerUser, 40);
});

test('config: flags missing mandatory values', () => {
  const { errors } = validateConfig(loadConfig({}));
  const joined = errors.join(' ');
  assert.match(joined, /SUPABASE_URL/);
  assert.match(joined, /SUPABASE_ANON_KEY/);
  assert.match(joined, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(joined, /CREDENTIAL_ENCRYPTION_KEY/);
});

test('config: valid environment produces no errors', () => {
  const { errors } = validateConfig(loadConfig(BASE_ENV));
  assert.deepEqual(errors, []);
});

test('config: strict mode throws, lenient mode tolerates optional gaps', () => {
  assert.throws(
    () => assertConfig(loadConfig({ NODE_ENV: 'production' }), { strict: true, logger: { warn() {} } }),
    /Invalid server configuration/
  );
  const result = assertConfig(loadConfig({ ...BASE_ENV, CREDENTIAL_ENCRYPTION_KEY: '' }), {
    strict: false,
    logger: { warn() {} }
  });
  assert.ok(result.errors.length >= 1);
});

test('config: non-hex credential key is reported as a warning', () => {
  assert.equal(isHexKey('a'.repeat(64)), true);
  assert.equal(isHexKey('short-key'), false);
  const { warnings } = validateConfig(loadConfig({ ...BASE_ENV, CREDENTIAL_ENCRYPTION_KEY: 'short-key' }));
  assert.match(warnings.join(' '), /not 64 hex characters/);
});

test('config: parses origins, admin list and booleans', () => {
  const config = loadConfig({
    ...BASE_ENV,
    ALLOWED_ORIGIN: 'https://a.example, https://b.example',
    ADMIN_EMAILS: 'Admin@Example.com, second@example.com',
    RATE_LIMIT_ENABLED: 'false',
    REQUIRE_AUTH_FOR_ORDERS: 'false'
  });
  assert.ok(config.allowedOrigins.includes('https://a.example'));
  assert.ok(config.allowedOrigins.includes('https://b.example'));
  assert.deepEqual(config.admin.emails, ['admin@example.com', 'second@example.com']);
  assert.equal(config.rateLimit.enabled, false);
  assert.equal(config.orders.requireAuth, false);
});

// -------------------------------------------------------------- validation
test('validation: trx ids are normalised and wildcards stripped', () => {
  assert.equal(validation.normalizeTrxId(' ab12 34cd '), 'AB1234CD');
  assert.equal(validation.normalizeTrxId('%'), '');
  assert.equal(validation.normalizeTrxId('ABC%_DEF'), 'ABCDEF');
  assert.equal(validation.normalizeTrxId('12345'), '', 'too short is rejected');
});

test('validation: phone, email, uuid and filename handling', () => {
  assert.equal(validation.normalizePhone('+880 1581-503522'), '01581503522');
  assert.equal(validation.normalizePhone('8801581503522'), '01581503522');
  assert.equal(validation.normalizePhone('01581503522'), '01581503522');
  assert.equal(validation.normalizePhone('1581503522'), '01581503522');
  assert.equal(validation.isEmail('user@example.com'), true);
  assert.equal(validation.isEmail('not-an-email'), false);
  assert.equal(validation.isUuid(crypto.randomUUID()), true);
  assert.equal(validation.isUuid('nope'), false);
  assert.equal(validation.sanitizeFileName('../../etc/passwd'), 'passwd');
  assert.equal(validation.sanitizeFileName('my file (1).pdf'), 'my_file__1_.pdf');
  assert.equal(validation.sanitizeFileName('...hidden'), 'hidden');
});

test('validation: idempotency keys accept safe charset only', () => {
  assert.equal(validation.normalizeIdempotencyKey('abc-123_XYZ.9'), 'abc-123_XYZ.9');
  assert.equal(validation.normalizeIdempotencyKey('has space'), '');
  assert.equal(validation.normalizeIdempotencyKey('short'), '');
});

test('validation: escaping neutralises markup', () => {
  assert.equal(validation.escapeHtml('<img src=x onerror=1>'), '&lt;img src=x onerror=1&gt;');
});

// ----------------------------------------------------------------- order id
test('orderId: format is JS-YYYY-<10 hex> and validates', () => {
  const id = generateOrderId({ year: 2026 });
  assert.match(id, /^JS-2026-[0-9A-F]{10}$/);
  assert.equal(isValidOrderId(id), true);
  assert.equal(isValidOrderId('JS-2026-1234'), false, 'legacy 4-digit ids are not accepted');
  assert.equal(isValidOrderId('ORD-2026-ABCDEF0123'), false);
});

test('orderId: values are unique across many generations', () => {
  const ids = new Set();
  for (let i = 0; i < 2000; i += 1) ids.add(generateOrderId());
  assert.equal(ids.size, 2000);
});

test('orderId: application codes use the sequence when provided', () => {
  assert.equal(generateApplicationCode({ sequence: 12, year: 2026 }), 'APP-2026-000012');
  assert.match(generateApplicationCode({ year: 2026 }), /^APP-2026-[0-9A-F]{12}$/);
});

// ------------------------------------------------------------------ pricing
const jobRows = new Map([
  [1, { id: 1, title: 'অফিস সহকারী', title_en: 'Office Assistant', org: 'মন্ত্রণালয়', org_en: 'Ministry', fee: 99, is_active: true }],
  [2, { id: 2, title: 'শিক্ষক', title_en: 'Teacher', org: 'শিক্ষা', org_en: 'Education', fee: 149, is_active: true }],
  [3, { id: 3, title: 'বন্ধ', title_en: 'Closed', org: 'X', org_en: 'X', fee: 99, is_active: false }],
  [4, { id: 4, title: 'ফ্রি', title_en: 'Zero', org: 'Y', org_en: 'Y', fee: 0, is_active: true }]
]);

const pricingDeps = {
  async fetchJobCirculars(ids) {
    const map = new Map();
    ids.forEach((id) => {
      if (jobRows.has(id)) map.set(id, jobRows.get(id));
    });
    return map;
  },
  async fetchServicePackage(id) {
    if (id === 10) return { id: 10, title: 'সার্ভিস', title_en: 'Service', tier: 'Basic', price: 499, is_active: true };
    if (id === 11) return { id: 11, title: 'বন্ধ সার্ভিস', price: 300, is_active: true, is_available: false };
    if (id === 12) return { id: 12, title: 'খালি দাম', price: 0, is_active: true };
    return null;
  }
};

test('pricing: job fees come from the database', async () => {
  const result = await resolveOrderPricing({ orderType: 'job_bundle', items: [{ id: 1, fee: 1 }, { id: 2, fee: 1 }] }, pricingDeps);
  assert.equal(result.subtotal, 248);
  assert.deepEqual(result.items.map((item) => item.fee), [99, 149]);
});

test('pricing: unknown item ids are rejected instead of trusting client fees', async () => {
  await assert.rejects(
    () => resolveOrderPricing({ orderType: 'job_bundle', items: [{ id: 999, fee: 1 }] }, pricingDeps),
    (err) => err instanceof AppError && err.status === 400 && err.code === 'item_unavailable'
  );
});

test('pricing: inactive circulars are rejected', async () => {
  await assert.rejects(
    () => resolveOrderPricing({ orderType: 'job_bundle', items: [{ id: 3 }] }, pricingDeps),
    (err) => err.code === 'item_unavailable'
  );
});

test('pricing: zero-fee circulars fall back to the server default, not the client value', async () => {
  const result = await resolveOrderPricing({ orderType: 'job_bundle', items: [{ id: 4, fee: 1 }] }, pricingDeps);
  assert.equal(result.subtotal, 99);
});

test('pricing: duplicate ids are charged once', async () => {
  const result = await resolveOrderPricing({ orderType: 'job_bundle', items: [{ id: 1 }, { id: 1 }, { id: 1 }] }, pricingDeps);
  assert.equal(result.items.length, 1);
  assert.equal(result.subtotal, 99);
});

test('pricing: bad item shapes and empty carts are rejected', async () => {
  assert.throws(() => normalizeItems([], 20), /at least one item/);
  assert.throws(() => normalizeItems([{ id: -1 }], 20), /valid job or service/);
  await assert.rejects(
    () => resolveOrderPricing({ orderType: 'job_bundle', items: Array.from({ length: 21 }, (_, i) => ({ id: i + 1 })) }, pricingDeps, { maxItems: 20 }),
    /at most 20 items/
  );
});

test('pricing: digital services require an active package', async () => {
  const ok = await resolveOrderPricing({ orderType: 'digital_service', serviceId: 10 }, pricingDeps);
  assert.equal(ok.subtotal, 499);

  await assert.rejects(
    () => resolveOrderPricing({ orderType: 'digital_service', serviceId: 999 }, pricingDeps),
    (err) => err.code === 'service_unavailable'
  );
  await assert.rejects(
    () => resolveOrderPricing({ orderType: 'digital_service', serviceId: 11 }, pricingDeps),
    (err) => err.code === 'service_paused'
  );
  await assert.rejects(
    () => resolveOrderPricing({ orderType: 'digital_service', serviceId: 12 }, pricingDeps),
    (err) => err.code === 'invalid_service_price'
  );
  await assert.rejects(() => resolveOrderPricing({ orderType: 'digital_service' }, pricingDeps), (err) => err.code === 'invalid_service');
});

// -------------------------------------------------------------------- promo
const basePromo = {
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
};

test('promo: percentage and fixed discounts keep a minimum payable of ৳1', () => {
  assert.deepEqual(computeDiscount(basePromo, 1000), { discount: 100, finalAmount: 900 });
  assert.deepEqual(computeDiscount({ ...basePromo, discount_type: 'fixed', discount_value: 5000 }, 1000), {
    discount: 999,
    finalAmount: 1
  });
  assert.deepEqual(computeDiscount({ ...basePromo, max_discount: 50 }, 1000), { discount: 50, finalAmount: 950 });
});

test('promo: unusable states are rejected with specific codes', () => {
  const now = Date.now();
  assert.throws(() => assertPromoUsable(null, 100), (err) => err.code === 'promo_invalid');
  assert.throws(() => assertPromoUsable({ ...basePromo, is_active: false }, 100), (err) => err.code === 'promo_inactive');
  assert.throws(
    () => assertPromoUsable({ ...basePromo, expires_at: new Date(now - 1000).toISOString() }, 100, now),
    (err) => err.code === 'promo_expired'
  );
  assert.throws(
    () => assertPromoUsable({ ...basePromo, usage_limit: 5, used_count: 5 }, 100),
    (err) => err.code === 'promo_exhausted'
  );
  assert.throws(
    () => assertPromoUsable({ ...basePromo, min_order_amount: 500 }, 100),
    (err) => err.code === 'promo_min_amount' && err.message === MESSAGES.minAmount(500)
  );
});

test('promo: validate returns amounts computed from the database row', async () => {
  const result = await validatePromo('save10', 1000, { fetchPromoByCode: async () => basePromo });
  assert.equal(result.code, 'SAVE10');
  assert.equal(result.discountAmount, 100);
  assert.equal(result.finalAmount, 900);
  assert.equal(result.originalAmount, 1000);
});

test('promo: unknown codes and wildcard input are rejected', async () => {
  await assert.rejects(() => validatePromo('NOPE', 100, { fetchPromoByCode: async () => null }), (err) => err.code === 'promo_invalid');
  await assert.rejects(() => validatePromo('%', 100, { fetchPromoByCode: async () => basePromo }), (err) => err.code === 'promo_invalid');
});

// -------------------------------------------------------------- rate limit
test('rate limit: blocks after the configured maximum and reports headers', () => {
  let now = 1_000_000;
  const limiter = createRateLimiter({
    name: 'test',
    windowMs: 60_000,
    max: 2,
    store: new MemoryStore({ now: () => now }),
    keyGenerator: () => 'key'
  });

  const run = () => {
    const headers = {};
    let error = null;
    const req = { headers: {}, ip: '1.2.3.4' };
    const res = { setHeader: (k, v) => (headers[k] = v) };
    limiter(req, res, (err) => (error = err));
    return { headers, error };
  };

  assert.ok(!run().error, 'first call passes through');
  const second = run();
  assert.ok(!second.error, 'second call passes through');
  assert.equal(second.headers['X-RateLimit-Remaining'], '0');

  const third = run();
  assert.ok(third.error instanceof AppError);
  assert.equal(third.error.status, 429);

  now += 61_000;
  assert.ok(!run().error, 'window resets after expiry');
});

test('rate limit: separate keys do not share counters', () => {
  const store = new MemoryStore();
  store.hit('a', 1000);
  store.hit('a', 1000);
  assert.equal(store.buckets.get('a').count, 2);
  assert.equal(store.buckets.get('b'), undefined);
});

// ----------------------------------------------------------- notifications
test('notifications: canonical fields are produced from the database row', () => {
  const serialized = serializeNotification({
    id: 'n1',
    title: 'নতুন অর্ডার',
    message: 'গৃহীত',
    order_id: 'JS-2026-ABCDEF0123',
    is_read: false,
    created_at: '2026-12-18T00:00:00Z'
  });

  assert.equal(serialized.title, 'নতুন অর্ডার');
  assert.equal(serialized.message, 'গৃহীত');
  assert.equal(serialized.order_id, 'JS-2026-ABCDEF0123');
  assert.equal(serialized.related_order_id, 'JS-2026-ABCDEF0123');
  assert.equal(serialized.is_read, false);
});

test('notifications: legacy-shaped rows still render (backward compatibility)', () => {
  const serialized = serializeNotification({ id: 'n2', title_bn: 'শিরোনাম', body_bn: 'বিস্তারিত', related_order_id: 'JS-1' });
  assert.equal(serialized.title, 'শিরোনাম');
  assert.equal(serialized.message, 'বিস্তারিত');
  assert.equal(serialized.order_id, 'JS-1');
});

test('notifications: missing values degrade to empty strings, never undefined', () => {
  const serialized = serializeNotification({ id: 'n3', is_read: 0 });
  assert.equal(serialized.title, '');
  assert.equal(serialized.message, '');
  assert.equal(serialized.order_id, '');
  assert.equal(serialized.is_read, false);
  assert.equal(serializeNotification(null), null);
});

test('notifications: unread counting uses the canonical flag', () => {
  const rows = serializeNotifications([
    { id: '1', title: 'a', is_read: false },
    { id: '2', title: 'b', is_read: true },
    { id: '3', title: 'c' }
  ]);
  assert.equal(countUnread(rows), 2);
});

// ------------------------------------------------------------------ uploads
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pdf = Buffer.from('%PDF-1.7\n...');
const html = Buffer.from('<html><script>alert(1)</script>');

test('uploads: accepts genuine jpeg/png/pdf within limits', () => {
  assert.equal(uploads.validateUploadedFile('educational_certificate', { size: pdf.length, mimetype: 'application/pdf', originalname: 'cert.pdf', buffer: pdf }), null);
  assert.equal(uploads.validateUploadedFile('profile_photo', { size: jpeg.length, mimetype: 'image/jpeg', originalname: 'me.jpg', buffer: jpeg }), null);
  assert.equal(uploads.validateUploadedFile('profile_photo', { size: png.length, mimetype: 'image/png', originalname: 'me.png', buffer: png }), null);
});

test('uploads: rejects spoofed mime types, bad extensions, oversized and empty files', () => {
  assert.match(
    uploads.validateUploadedFile('profile_photo', { size: html.length, mimetype: 'image/jpeg', originalname: 'x.jpg', buffer: html }),
    /content does not match/
  );
  assert.match(
    uploads.validateUploadedFile('profile_photo', { size: jpeg.length, mimetype: 'image/jpeg', originalname: 'x.exe', buffer: jpeg }),
    /extension/
  );
  assert.match(
    uploads.validateUploadedFile('profile_photo', { size: 3 * 1024 * 1024, mimetype: 'image/jpeg', originalname: 'x.jpg', buffer: jpeg }),
    /size must be under 2 MB/
  );
  assert.match(uploads.validateUploadedFile('profile_photo', null), /No file/);
  assert.match(uploads.validateUploadedFile('unknown_type', { size: 1 }), /Invalid document type/);
});

test('uploads: admin-defined slots are clamped to 1–5 MB', () => {
  const rule = uploads.ruleFromSlot({ max_mb: 99, accepted_kind: 'image' });
  assert.equal(rule.maxBytes, 5 * 1024 * 1024);
  assert.deepEqual(rule.mimes, ['image/jpeg', 'image/png', 'image/webp']);

  const small = uploads.ruleFromSlot({ max_mb: 0, accepted_kind: 'image_pdf' });
  assert.equal(small.maxBytes, 1 * 1024 * 1024);
});

// --------------------------------------------------------------- crypto
test('crypto: AES-256-GCM round-trips and produces unique ciphertexts', () => {
  const config = { crypto: { credentialKey: 'b'.repeat(64) } };
  const first = encryptSecret('1234', config);
  const second = encryptSecret('1234', config);

  assert.notEqual(first, second, 'random IV per message');
  assert.equal(decryptSecret(first, config), '1234');
  assert.match(first, /^enc:v1:[0-9a-f]{24}:[0-9a-f]{32}:/);
  assert.equal(encryptSecret('', config), '');
  assert.equal(decryptSecret('', config), '');
});

test('crypto: tampered ciphertext fails authentication', () => {
  const config = { crypto: { credentialKey: 'b'.repeat(64) } };
  const encrypted = encryptSecret('secret-pin', config);
  const parts = encrypted.split(':');
  parts[4] = parts[4].replace(/^../, 'ff');
  assert.throws(() => decryptSecret(parts.join(':'), config));
});

test('crypto: missing key fails loudly, non-hex keys are hashed', () => {
  assert.throws(() => encryptSecret('x', { crypto: { credentialKey: '' } }), /CREDENTIAL_ENCRYPTION_KEY/);
  const weak = { crypto: { credentialKey: 'a-human-readable-passphrase' } };
  assert.equal(decryptSecret(encryptSecret('pin', weak), weak), 'pin');
  assert.equal(isCredentialCryptoConfigured({ crypto: { credentialKey: 'k' } }), true);
  assert.equal(isCredentialCryptoConfigured({ crypto: { credentialKey: '' } }), false);
});

// ----------------------------------------------------------------- sheets
test('sheets: exact header contract passes validation', () => {
  const result = validateHeaders(EXPECTED_HEADERS);
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);
});

test('sheets: inserted/misordered columns block the sync', () => {
  const shifted = ['Timestamp', 'Order ID', 'Customer Name'];
  const result = validateHeaders(shifted);
  assert.equal(result.ok, false);
  assert.ok(result.missing.length > 0 || result.misordered);
});

// ----------------------------------------------------------- reveal tokens
test('reveal tokens: single use, TTL and owner binding', () => {
  let now = 1_000_000;
  const store = new RevealTokenStore({ ttlSeconds: 60, now: () => now });
  const { token } = store.issue({ userId: 'u1', applicationId: 'a1' });

  assert.equal(store.consume(token, { userId: 'u2', applicationId: 'a1' }).ok, false, 'other user cannot use it');
  const first = store.consume(token, { userId: 'u1', applicationId: 'a1' });
  assert.equal(first.ok, true);
  const second = store.consume(token, { userId: 'u1', applicationId: 'a1' });
  assert.equal(second.ok, false, 'tokens are single use');
  assert.equal(second.reason, 'invalid');

  const expiring = store.issue({ userId: 'u1', applicationId: 'a1' });
  now += 61_000;
  assert.equal(store.consume(expiring.token, { userId: 'u1', applicationId: 'a1' }).reason, 'expired');
});
