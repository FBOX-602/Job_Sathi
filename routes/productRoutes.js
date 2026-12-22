'use strict';

/**
 * Product catalogue API.
 *
 * Public (read-only, cached for a minute):
 *   GET /api/product-categories
 *   GET /api/products?category=<id>&featured=1
 *
 * Admin (bearer token + ADMIN_EMAILS, same guard as the other admin routes):
 *   GET    /api/admin/products                       catalogue for the panel
 *   POST   /api/admin/product-categories
 *   PATCH  /api/admin/product-categories/:id
 *   DELETE /api/admin/product-categories/:id[?force=1]
 *   POST   /api/admin/products
 *   PATCH  /api/admin/products/:id
 *   DELETE /api/admin/products/:id
 *   POST   /api/admin/products/image                 raw image body → public URL
 *
 * Nothing here touches job data: the catalogue is its own pair of tables
 * (migration 20261224000001_product_catalog.sql). Reads fall back to the
 * publishable key exactly like /api/services, so a missing service-role secret
 * cannot blank the products page.
 */

const express = require('express');
const { randomUUID } = require('crypto');
const { badRequest, conflict, notFound, unavailable } = require('../lib/errors');
const { logAdminActivity } = require('../lib/audit');
const {
  MAX_IMAGE_BYTES,
  imageExtensionFor,
  mapDbCategory,
  mapDbProduct,
  parseId,
  validateCategoryInput,
  validateProductInput
} = require('../lib/products');

const IMAGE_BUCKET = 'product-images';
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/** 5xx hints the administrator must see (run this migration / check storage). */
function operatorHint(message, code) {
  const error = unavailable(message, code);
  error.alwaysExpose = true;
  return error;
}

function isPubliclyVisible(row) {
  return Boolean(row) && row.is_active !== false;
}

function orderProducts(rows) {
  return [...rows].sort((a, b) => {
    const sortDiff = Number(a.sort_order ?? 10) - Number(b.sort_order ?? 10);
    if (sortDiff !== 0) return sortDiff;
    return Number(a.id ?? 0) - Number(b.id ?? 0);
  });
}

function createProductRoutes({ client, anonClient, createAnonClient, config, logger }) {
  const router = express.Router();

  let lazyAnonClient;
  function anonDatabase() {
    if (anonClient !== undefined) return anonClient;
    if (lazyAnonClient === undefined) {
      try {
        lazyAnonClient = typeof createAnonClient === 'function' ? createAnonClient(config) : null;
      } catch (err) {
        logger.warn?.('[products] publishable-key client could not be created', { errorMessage: err.message });
        lazyAnonClient = null;
      }
    }
    return lazyAnonClient;
  }

  async function readListing(table, build) {
    const fallback = anonDatabase();
    const attempts = [];
    if (client) attempts.push(['service-role', client]);
    if (fallback && fallback !== client) attempts.push(['publishable', fallback]);
    if (attempts.length === 0) return { rows: null, failure: { message: 'no database client configured' } };

    let failure = null;
    for (const [label, db] of attempts) {
      try {
        const { data, error } = await build(db);
        if (!error) return { rows: data || [], failure: null, via: label };
        failure = { via: label, message: error.message };
        logger.warn?.(`[products] ${table} query rejected (${label} key)`, { errorMessage: error.message });
      } catch (err) {
        failure = { via: label, message: err.message };
        logger.warn?.(`[products] ${table} query threw (${label} key)`, { errorMessage: err.message });
      }
    }
    return { rows: null, failure };
  }

  // ------------------------------------------------------------------ public
  router.get('/api/product-categories', async (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=60');
    if (!client && !anonDatabase()) return res.json({ categories: [], reason: 'database_not_configured' });

    const { rows, failure } = await readListing('product_categories', (db) =>
      db.from('product_categories').select('*').order('sort_order', { ascending: true }).order('id', { ascending: true })
    );

    if (failure) return res.json({ categories: [], reason: 'query_failed', error: failure.message, via: failure.via });
    return res.json({ categories: rows.filter(isPubliclyVisible).map(mapDbCategory) });
  });

  router.get('/api/products', async (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=60');
    if (!client && !anonDatabase()) return res.json({ products: [], reason: 'database_not_configured' });

    const categoryId = parseId(req.query.category);
    const featuredOnly = ['1', 'true', 'yes'].includes(String(req.query.featured || '').toLowerCase());

    const [categoryResult, productResult] = await Promise.all([
      readListing('product_categories', (db) => db.from('product_categories').select('*')),
      readListing('products', (db) => db.from('products').select('*'))
    ]);

    if (productResult.failure) {
      return res.json({ products: [], reason: 'query_failed', error: productResult.failure.message, via: productResult.failure.via });
    }

    const lookup = new Map((categoryResult.rows || []).map((row) => [String(row.id), row]));
    const products = orderProducts(productResult.rows.filter(isPubliclyVisible))
      .filter((row) => (categoryId === null ? true : String(row.category_id) === String(categoryId)))
      .filter((row) => (featuredOnly ? row.is_featured === true : true))
      .map((row) => mapDbProduct(row, lookup));

    return res.json({
      products,
      categories: (categoryResult.rows || []).filter(isPubliclyVisible).map(mapDbCategory)
    });
  });

  return router;
}

function createAdminProductRoutes({ client, auth, logger }) {
  const router = express.Router();

  router.use('/api/admin', auth.requireAdmin);
  router.use('/api/admin', (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });

  function audit(req, action, entityId, details = {}) {
    return logAdminActivity(
      client,
      { adminUser: req.user?.email || req.user?.id || 'unknown', action, entityType: 'product_catalog', entityId, details },
      logger
    );
  }

  /** Friendly translation of the "table does not exist" Postgres error. */
  function explainDbError(error, table) {
    if (!error) return null;
    if (error.code === '42P01' || /relation .* does not exist/i.test(error.message || '')) {
      return operatorHint(
        `টেবিল "${table}" এখনো তৈরি হয়নি — supabase/migrations/20261224000001_product_catalog.sql চালান।`,
        'migration_missing'
      );
    }
    return null;
  }

  async function loadAll() {
    const [categories, products] = await Promise.all([
      client.from('product_categories').select('*').order('sort_order', { ascending: true }).order('id', { ascending: true }),
      client.from('products').select('*').order('sort_order', { ascending: true }).order('id', { ascending: true })
    ]);

    const categoryError = categories.error || products.error;
    const explained = explainDbError(categoryError, categories.error ? 'product_categories' : 'products');
    if (explained) throw explained;
    if (categoryError) throw new Error(categoryError.message);

    const lookup = new Map((categories.data || []).map((row) => [String(row.id), row]));
    return {
      categories: (categories.data || []).map(mapDbCategory),
      products: (products.data || []).map((row) => mapDbProduct(row, lookup)),
      storage: { bucket: IMAGE_BUCKET, configured: Boolean(client.storage?.from) }
    };
  }

  /** Attach the category name to a single product response. */
  async function withCategory(row) {
    if (!row || row.category_id === null || row.category_id === undefined) return mapDbProduct(row);
    const { data } = await client.from('product_categories').select('*').eq('id', row.category_id).limit(1);
    const lookup = new Map((data || []).map((category) => [String(category.id), category]));
    return mapDbProduct(row, lookup);
  }

  async function requireCategory(id) {
    const { data, error } = await client.from('product_categories').select('id').eq('id', id).limit(1);
    if (error) throw explainDbError(error, 'product_categories') || new Error(error.message);
    if (!data || data.length === 0) throw badRequest('সঠিক ক্যাটাগরি বাছুন — এই ক্যাটাগরি পাওয়া যায়নি।', 'invalid_category');
    return data[0];
  }

  // ---------------------------------------------------------------- catalogue
  router.get('/api/admin/products', async (req, res, next) => {
    try {
      res.json(await loadAll());
    } catch (err) {
      next(err);
    }
  });

  // --------------------------------------------------------------- categories
  router.post('/api/admin/product-categories', async (req, res, next) => {
    try {
      const { ok, values, errors } = validateCategoryInput(req.body || {});
      if (!ok) throw badRequest(errors[0].message, 'invalid_category', errors);

      const { data, error } = await client.from('product_categories').insert(values).select('*').single();
      if (error) {
        if (error.code === '23505') throw conflict('এই নামে একটি ক্যাটাগরি আগেই আছে।', 'category_exists');
        throw explainDbError(error, 'product_categories') || new Error(error.message);
      }

      await audit(req, 'product_category_create', data.id, { name: data.name });
      res.status(201).json({ ok: true, category: mapDbCategory(data) });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/api/admin/product-categories/:id', async (req, res, next) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) throw badRequest('সঠিক ক্যাটাগরি আইডি দিন।', 'invalid_id');

      const { ok, values, errors } = validateCategoryInput(req.body || {}, { partial: true });
      if (!ok) throw badRequest(errors[0].message, 'invalid_category', errors);
      if (Object.keys(values).length === 0) throw badRequest('বদলানোর জন্য কোনো ফিল্ড পাঠানো হয়নি।', 'empty_patch');

      const { data, error } = await client.from('product_categories').update(values).eq('id', id).select('*').single();
      if (error) {
        if (error.code === '23505') throw conflict('এই নামে একটি ক্যাটাগরি আগেই আছে।', 'category_exists');
        if (error.code === 'PGRST116') throw notFound('ক্যাটাগরি পাওয়া যায়নি।', 'category_not_found');
        throw explainDbError(error, 'product_categories') || new Error(error.message);
      }
      if (!data) throw notFound('ক্যাটাগরি পাওয়া যায়নি।', 'category_not_found');

      await audit(req, 'product_category_update', id, { fields: Object.keys(values) });
      res.json({ ok: true, category: mapDbCategory(data) });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/api/admin/product-categories/:id', async (req, res, next) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) throw badRequest('সঠিক ক্যাটাগরি আইডি দিন।', 'invalid_id');
      const force = ['1', 'true', 'yes'].includes(String(req.query.force || '').toLowerCase());

      const { data: linked, error: linkedError } = await client.from('products').select('id').eq('category_id', id);
      if (linkedError) throw explainDbError(linkedError, 'products') || new Error(linkedError.message);

      if (linked.length > 0 && !force) {
        throw conflict(
          `এই ক্যাটাগরিতে ${linked.length}টি প্রোডাক্ট আছে। আগে সেগুলো সরান, অথবা "প্রোডাক্টগুলো ক্যাটাগরি ছাড়া রাখুন" বেছে নিন।`,
          'category_in_use'
        );
      }
      if (linked.length > 0) {
        const { error: detachError } = await client.from('products').update({ category_id: null }).eq('category_id', id);
        if (detachError) throw explainDbError(detachError, 'products') || new Error(detachError.message);
      }

      const { error } = await client.from('product_categories').delete().eq('id', id);
      if (error) throw explainDbError(error, 'product_categories') || new Error(error.message);

      await audit(req, 'product_category_delete', id, { detachedProducts: linked.length });
      res.json({ ok: true, deleted: true, detachedProducts: linked.length });
    } catch (err) {
      next(err);
    }
  });

  // ------------------------------------------------------------- image upload
  router.post(
    '/api/admin/products/image',
    express.raw({ type: IMAGE_TYPES, limit: '5mb' }),
    async (req, res, next) => {
      try {
        const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const buffer = Buffer.isBuffer(req.body) ? req.body : null;
        if (!buffer || buffer.length === 0) {
          throw badRequest('ছবি পাওয়া যায়নি — jpg, png বা webp ফাইল পাঠান।', 'image_missing');
        }
        if (buffer.length > MAX_IMAGE_BYTES) {
          throw badRequest('ছবিটি ৪ MB-এর বড় — ছোট ছবি দিন।', 'image_too_large');
        }

        const ext = imageExtensionFor(contentType, buffer);
        if (!ext) throw badRequest('শুধু jpg, png বা webp ছবি আপলোড করা যাবে।', 'image_type_not_allowed');

        if (!client.storage?.from) {
          throw operatorHint(
            'ছবি রাখার স্টোরেজ কনফিগার করা নেই — মাইগ্রেশন (product-images বাকেট) চালান, অথবা ছবির লিংক দিয়ে সেভ করুন।',
            'storage_unavailable'
          );
        }

        const path = `products/${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`;
        const bucket = client.storage.from(IMAGE_BUCKET);
        const { error } = await bucket.upload(path, buffer, {
          contentType,
          cacheControl: '31536000',
          upsert: false
        });
        if (error) {
          throw operatorHint(`ছবি আপলোড ব্যর্থ: ${error.message}`, 'image_upload_failed');
        }

        const { data } = bucket.getPublicUrl(path);
        await audit(req, 'product_image_upload', path, { bytes: buffer.length, contentType });
        res.status(201).json({ ok: true, path, url: data?.publicUrl || '' });
      } catch (err) {
        next(err);
      }
    }
  );

  // ----------------------------------------------------------------- products
  router.post('/api/admin/products', async (req, res, next) => {
    try {
      const { ok, values, errors } = validateProductInput(req.body || {});
      if (!ok) throw badRequest(errors[0].message, 'invalid_product', errors);
      if (values.category_id !== null) await requireCategory(values.category_id);

      const { data, error } = await client.from('products').insert(values).select('*').single();
      if (error) throw explainDbError(error, 'products') || new Error(error.message);

      await audit(req, 'product_create', data.id, { title: data.title, price: data.price });
      res.status(201).json({ ok: true, product: await withCategory(data) });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/api/admin/products/:id', async (req, res, next) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) throw badRequest('সঠিক প্রোডাক্ট আইডি দিন।', 'invalid_id');

      const { ok, values, errors } = validateProductInput(req.body || {}, { partial: true });
      if (!ok) throw badRequest(errors[0].message, 'invalid_product', errors);
      if (Object.keys(values).length === 0) throw badRequest('বদলানোর জন্য কোনো ফিল্ড পাঠানো হয়নি।', 'empty_patch');
      if (values.category_id !== undefined && values.category_id !== null) await requireCategory(values.category_id);

      const { data, error } = await client.from('products').update(values).eq('id', id).select('*').single();
      if (error) {
        if (error.code === 'PGRST116') throw notFound('প্রোডাক্ট পাওয়া যায়নি।', 'product_not_found');
        throw explainDbError(error, 'products') || new Error(error.message);
      }
      if (!data) throw notFound('প্রোডাক্ট পাওয়া যায়নি।', 'product_not_found');

      await audit(req, 'product_update', id, { fields: Object.keys(values) });
      res.json({ ok: true, product: await withCategory(data) });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/api/admin/products/:id', async (req, res, next) => {
    try {
      const id = parseId(req.params.id);
      if (id === null) throw badRequest('সঠিক প্রোডাক্ট আইডি দিন।', 'invalid_id');

      const { error } = await client.from('products').delete().eq('id', id);
      if (error) throw explainDbError(error, 'products') || new Error(error.message);

      await audit(req, 'product_delete', id);
      res.json({ ok: true, deleted: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createProductRoutes, createAdminProductRoutes, IMAGE_BUCKET };
