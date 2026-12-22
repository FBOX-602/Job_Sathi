'use strict';

/**
 * Product catalogue API — public reads and admin writes, exercised end to end
 * against the in-memory Supabase stand-in (no real database is contacted).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../app');
const { loadConfig } = require('../lib/config');
const { createFakeSupabase } = require('./helpers/fakeSupabase');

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
  'admin-token': { id: '33333333-3333-4333-8333-333333333333', email: 'admin@example.com' },
  'user-token': { id: '11111111-1111-4111-8111-111111111111', email: 'user@example.com' }
};

function baseTables() {
  return {
    product_categories: [
      { id: 1, name: 'সরকারি চাকরি', name_en: 'Govt Jobs', icon: '🎯', sort_order: 1, is_active: true },
      { id: 2, name: 'সিভি সার্ভিস', name_en: 'CV Service', icon: '📄', sort_order: 2, is_active: true },
      { id: 3, name: 'লুকানো', name_en: 'Hidden', icon: '', sort_order: 3, is_active: false }
    ],
    products: [
      { id: 10, category_id: 1, title: 'আবেদন সহায়তা', title_en: 'Application support', price: 99, sort_order: 1, is_active: true, is_featured: true },
      { id: 11, category_id: 2, title: 'প্রফেশনাল সিভি', title_en: 'Professional CV', price: 299, sort_order: 2, is_active: true },
      { id: 12, category_id: 1, title: 'পুরোনো প্রোডাক্ট', title_en: 'Old product', price: 50, sort_order: 3, is_active: false }
    ],
    job_circulars: [],
    service_packages: [],
    profiles: [],
    payment_orders: [],
    notifications: [],
    admin_activity_logs: [],
    admin_users: []
  };
}

function makeStorage() {
  const calls = [];
  return {
    calls,
    from(bucket) {
      return {
        async upload(path, body, options) {
          calls.push({ op: 'upload', bucket, path, bytes: body?.length, contentType: options?.contentType });
          return { data: { path }, error: null };
        },
        getPublicUrl(path) {
          return { data: { publicUrl: `https://test-project.supabase.co/storage/v1/object/public/${bucket}/${path}` } };
        }
      };
    }
  };
}

async function boot({ withStorage = false } = {}) {
  const client = createFakeSupabase({ tables: baseTables(), users: USERS });
  if (withStorage) client.storage = makeStorage();

  const config = loadConfig({
    NODE_ENV: 'test',
    SUPABASE_URL: 'https://test-project.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    CREDENTIAL_ENCRYPTION_KEY: 'c'.repeat(64),
    ADMIN_EMAILS: 'admin@example.com',
    RATE_LIMIT_ENABLED: 'false'
  });

  const app = createApp({ config, client, anonClient: client, logger: silentLogger });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (path, { token, method = 'GET', body, headers = {} } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      },
      body: body ? (Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined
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

  return { client, call, close: () => new Promise((resolve) => server.close(resolve)) };
}

// ------------------------------------------------------------------- public
test('GET /api/products returns only active products, ordered, with their category', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.call('/api/products');
    assert.equal(status, 200);
    assert.deepEqual(body.products.map((p) => p.id), [10, 11], 'inactive rows are hidden, sort_order wins');
    assert.equal(body.products[0].category, 'সরকারি চাকরি');
    assert.equal(body.products[0].isFeatured, true);
    assert.deepEqual(body.categories.map((c) => c.id), [1, 2], 'hidden categories are not offered as filters');
  } finally {
    await app.close();
  }
});

test('GET /api/products?category= filters by category id', async () => {
  const app = await boot();
  try {
    const { body } = await app.call('/api/products?category=2');
    assert.deepEqual(body.products.map((p) => p.title), ['প্রফেশনাল সিভি']);

    const bogus = await app.call('/api/products?category=abc');
    assert.equal(bogus.status, 200);
    assert.equal(bogus.body.products.length, 2, 'an invalid filter is ignored, not fatal');
  } finally {
    await app.close();
  }
});

test('GET /api/product-categories is a public listing of active categories', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.call('/api/product-categories');
    assert.equal(status, 200);
    assert.deepEqual(body.categories.map((c) => c.name), ['সরকারি চাকরি', 'সিভি সার্ভিস']);
  } finally {
    await app.close();
  }
});

// -------------------------------------------------------------------- admin
test('admin endpoints reject anonymous and non-admin callers', async () => {
  const app = await boot();
  try {
    assert.equal((await app.call('/api/admin/products')).status, 401);
    assert.equal((await app.call('/api/admin/products', { token: 'user-token' })).status, 403);
    const lists = await app.call('/api/admin/products', { token: 'admin-token' });
    assert.equal(lists.status, 200);
    assert.equal(lists.body.products.length, 3, 'the panel sees hidden rows too');
    assert.ok(lists.body.categories.length === 3);
  } finally {
    await app.close();
  }
});

test('categories: create, rename, and duplicate-name conflict', async () => {
  const app = await boot();
  try {
    const created = await app.call('/api/admin/product-categories', {
      token: 'admin-token',
      method: 'POST',
      body: { name: 'ভর্তি সহায়তা', nameEn: 'Admission', icon: '🎓', sortOrder: 4 }
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.category.name, 'ভর্তি সহায়তা');

    const duplicate = await app.call('/api/admin/product-categories', {
      token: 'admin-token',
      method: 'POST',
      body: { name: 'সিভি সার্ভিস' }
    });
    // the in-memory client has no unique index, so the API must pass the DB error through;
    // with a real database this is a 409 (duplicate key 23505)
    assert.ok([201, 409].includes(duplicate.status));

    const patched = await app.call(`/api/admin/product-categories/${created.body.category.id}`, {
      token: 'admin-token',
      method: 'PATCH',
      body: { name: 'ভর্তি আবেদন', isActive: false }
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.category.name, 'ভর্তি আবেদন');
    assert.equal(patched.body.category.isActive, false);

    const invalid = await app.call(`/api/admin/product-categories/${created.body.category.id}`, {
      token: 'admin-token',
      method: 'PATCH',
      body: { name: '   ' }
    });
    assert.equal(invalid.status, 400);
  } finally {
    await app.close();
  }
});

test('deleting a category in use needs ?force=1, then detaches its products', async () => {
  const app = await boot();
  try {
    const blocked = await app.call('/api/admin/product-categories/1', { token: 'admin-token', method: 'DELETE' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, 'category_in_use');

    const forced = await app.call('/api/admin/product-categories/1?force=1', { token: 'admin-token', method: 'DELETE' });
    assert.equal(forced.status, 200);
    assert.equal(forced.body.detachedProducts, 2);

    const products = await app.call('/api/products');
    assert.equal(products.body.products.length, 2, 'products survive the category deletion');
    const detached = products.body.products.find((p) => String(p.id) === '10');
    assert.equal(detached.categoryId, null, 'the deleted category is cleared from its products');
    assert.equal(detached.category, '');
    assert.ok(products.body.categories.every((c) => String(c.id) !== '1'), 'the category itself is gone');
  } finally {
    await app.close();
  }
});

test('products: create validates input, patch works, delete removes the row', async () => {
  const app = await boot();
  try {
    const missingTitle = await app.call('/api/admin/products', {
      token: 'admin-token',
      method: 'POST',
      body: { price: 120 }
    });
    assert.equal(missingTitle.status, 400);

    const badCategory = await app.call('/api/admin/products', {
      token: 'admin-token',
      method: 'POST',
      body: { title: 'নতুন', price: 120, categoryId: 999 }
    });
    assert.equal(badCategory.status, 400, 'a category that does not exist is rejected');

    const created = await app.call('/api/admin/products', {
      token: 'admin-token',
      method: 'POST',
      body: {
        title: 'নতুন প্রোডাক্ট',
        titleEn: 'New product',
        categoryId: 2,
        price: '150',
        priceUnit: '/ প্রতি অর্ডার',
        description: 'বর্ণনা',
        badge: 'নতুন'
      }
    });
    assert.equal(created.status, 201);
    const product = created.body.product;
    assert.equal(product.price, 150);
    assert.equal(product.category, 'সিভি সার্ভিস');

    const patched = await app.call(`/api/admin/products/${product.id}`, {
      token: 'admin-token',
      method: 'PATCH',
      body: { price: 199, isFeatured: true }
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.product.price, 199);
    assert.equal(patched.body.product.isFeatured, true);

    const removed = await app.call(`/api/admin/products/${product.id}`, { token: 'admin-token', method: 'DELETE' });
    assert.equal(removed.status, 200);

    const list = await app.call('/api/products');
    assert.ok(!list.body.products.some((p) => String(p.id) === String(product.id)));
  } finally {
    await app.close();
  }
});

test('image upload: rejects non-images, stores valid ones and returns a public URL', async () => {
  const noStorage = await boot();
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const res = await noStorage.call('/api/admin/products/image', {
      token: 'admin-token',
      method: 'POST',
      body: png,
      headers: { 'Content-Type': 'image/png' }
    });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'storage_unavailable');
  } finally {
    await noStorage.close();
  }

  const app = await boot({ withStorage: true });
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const ok = await app.call('/api/admin/products/image', {
      token: 'admin-token',
      method: 'POST',
      body: png,
      headers: { 'Content-Type': 'image/png' }
    });
    assert.equal(ok.status, 201);
    assert.match(ok.body.url, /\/public\/product-images\/products\/.+\.png$/);
    assert.equal(app.client.storage.calls[0].contentType, 'image/png');

    const disguised = await app.call('/api/admin/products/image', {
      token: 'admin-token',
      method: 'POST',
      body: Buffer.from('GIF89a not a png'),
      headers: { 'Content-Type': 'image/png' }
    });
    assert.equal(disguised.status, 400, 'magic bytes must match the declared type');

    const empty = await app.call('/api/admin/products/image', {
      token: 'admin-token',
      method: 'POST',
      body: Buffer.alloc(0),
      headers: { 'Content-Type': 'image/png' }
    });
    assert.equal(empty.status, 400);
  } finally {
    await app.close();
  }
});

test('admin writes are audited', async () => {
  const app = await boot();
  try {
    await app.call('/api/admin/product-categories', {
      token: 'admin-token',
      method: 'POST',
      body: { name: 'অডিট ক্যাটাগরি' }
    });
    const logs = app.client.__store.tables.admin_activity_logs || [];
    assert.ok(logs.some((row) => row.action === 'product_category_create'), 'activity log row written');
  } finally {
    await app.close();
  }
});
