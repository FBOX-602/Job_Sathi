'use strict';

/**
 * Product catalogue: validation + database mapping.
 *
 * The catalogue is small but the rules matter, so everything here is pure and
 * covered by unit tests:
 *   - the panel sends strings from form inputs; we normalise to the exact
 *     column types (`integer`, `boolean`, `text`)
 *   - `PATCH` validates only the fields that were actually sent
 *   - nothing the database returns is trusted blindly (prices, booleans and
 *     arrays are coerced to the shape the browser expects)
 *
 * Tables: public.product_categories, public.products (see
 * supabase/migrations/20261224000001_product_catalog.sql).
 */

const TEXT_LIMITS = {
  name: 80,
  title: 160,
  badge: 40,
  icon: 16,
  priceUnit: 40,
  imageUrl: 600,
  description: 4000
};

const MAX_PRICE = 10_000_000;
const MAX_SORT = 9999;

/** Uploaded product images: 4 MB, the same magic-byte checked types as docs. */
const IMAGE_RULES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
};
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

function asText(value, max = 200) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Multi-line copy keeps its line breaks; only trim the edges. */
function asLongText(value, max = TEXT_LIMITS.description) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r\n/g, '\n').trim().slice(0, max);
}

function has(body, key) {
  return Object.prototype.hasOwnProperty.call(body || {}, key);
}

function parseBool(value, fallback = true) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const normalised = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'active'].includes(normalised)) return true;
  if (['0', 'false', 'no', 'off', 'inactive'].includes(normalised)) return false;
  return fallback;
}

function parsePrice(value) {
  if (value === '' || value === null || value === undefined) return 0;
  const text = String(value).replace(/[৳,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const number = Number(text);
  if (!Number.isFinite(number) || number < 0 || number > MAX_PRICE) return null;
  return Math.round(number);
}

function parseSortOrder(value, fallback = 10) {
  if (value === '' || value === null || value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(MAX_SORT, Math.max(0, Math.round(number)));
}

/** Ids come from forms as strings; only digits are accepted. */
function parseId(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** Absolute http(s) links only: javascript:/data: URLs must never reach the page. */
function normaliseImageUrl(value) {
  const url = asText(value, TEXT_LIMITS.imageUrl);
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) return null;
  return url;
}

function imageExtensionFor(mime, buffer) {
  const ext = IMAGE_RULES[String(mime || '').toLowerCase()];
  if (!ext || !Buffer.isBuffer(buffer)) return null;
  if (ext === 'jpg') return buffer.length > 2 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff ? ext : null;
  if (ext === 'png') return buffer.length > 3 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 ? ext : null;
  if (ext === 'webp') {
    return buffer.length > 11 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      ? ext
      : null;
  }
  return null;
}

/**
 * @returns {{ok: boolean, values: object, errors: Array<{field: string, message: string}>}}
 */
function validateCategoryInput(body = {}, { partial = false } = {}) {
  const errors = [];
  const values = {};

  if (!partial || has(body, 'name')) {
    const name = asText(body.name, TEXT_LIMITS.name);
    if (!name) errors.push({ field: 'name', message: 'ক্যাটাগরির নাম দিন।' });
    values.name = name;
  }
  if (!partial || has(body, 'nameEn')) {
    values.name_en = asText(body.nameEn ?? body.name_en, TEXT_LIMITS.name);
  }
  if (!partial || has(body, 'icon')) {
    values.icon = asText(body.icon, TEXT_LIMITS.icon);
  }
  if (!partial || has(body, 'imageUrl') || has(body, 'image_url')) {
    const imageUrl = normaliseImageUrl(body.imageUrl ?? body.image_url);
    if (imageUrl === null) errors.push({ field: 'imageUrl', message: 'ছবির লিংক http(s) দিয়ে শুরু হতে হবে।' });
    values.image_url = imageUrl || '';
  }
  if (!partial || has(body, 'sortOrder') || has(body, 'sort_order')) {
    values.sort_order = parseSortOrder(body.sortOrder ?? body.sort_order, 10);
  }
  if (!partial || has(body, 'isActive') || has(body, 'is_active')) {
    values.is_active = parseBool(body.isActive ?? body.is_active, true);
  }

  return { ok: errors.length === 0, values, errors };
}

/**
 * @returns {{ok: boolean, values: object, errors: Array<{field: string, message: string}>}}
 */
function validateProductInput(body = {}, { partial = false } = {}) {
  const errors = [];
  const values = {};

  if (!partial || has(body, 'title')) {
    const title = asText(body.title, TEXT_LIMITS.title);
    if (!title) errors.push({ field: 'title', message: 'প্রোডাক্টের নাম দিন।' });
    values.title = title;
  }
  if (!partial || has(body, 'titleEn') || has(body, 'title_en')) {
    values.title_en = asText(body.titleEn ?? body.title_en, TEXT_LIMITS.title);
  }
  if (!partial || has(body, 'categoryId') || has(body, 'category_id')) {
    const raw = body.categoryId ?? body.category_id;
    if (raw === '' || raw === null || raw === undefined) {
      values.category_id = null;
    } else {
      const id = parseId(raw);
      if (id === null) errors.push({ field: 'categoryId', message: 'সঠিক ক্যাটাগরি বাছুন।' });
      values.category_id = id;
    }
  }
  if (!partial || has(body, 'price')) {
    const price = parsePrice(body.price);
    if (price === null) errors.push({ field: 'price', message: 'দাম ০ বা তার বেশি সংখ্যায় দিন।' });
    values.price = price ?? 0;
  }
  if (!partial || has(body, 'priceUnit') || has(body, 'price_unit')) {
    values.price_unit = asText(body.priceUnit ?? body.price_unit, TEXT_LIMITS.priceUnit);
  }
  if (!partial || has(body, 'priceUnitEn') || has(body, 'price_unit_en')) {
    values.price_unit_en = asText(body.priceUnitEn ?? body.price_unit_en, TEXT_LIMITS.priceUnit);
  }
  if (!partial || has(body, 'description')) {
    values.description = asLongText(body.description);
  }
  if (!partial || has(body, 'descriptionEn') || has(body, 'description_en')) {
    values.description_en = asLongText(body.descriptionEn ?? body.description_en);
  }
  if (!partial || has(body, 'imageUrl') || has(body, 'image_url')) {
    const imageUrl = normaliseImageUrl(body.imageUrl ?? body.image_url);
    if (imageUrl === null) errors.push({ field: 'imageUrl', message: 'ছবির লিংক http(s) দিয়ে শুরু হতে হবে।' });
    values.image_url = imageUrl || '';
  }
  if (!partial || has(body, 'badge')) {
    values.badge = asText(body.badge, TEXT_LIMITS.badge);
  }
  if (!partial || has(body, 'isFeatured') || has(body, 'is_featured')) {
    values.is_featured = parseBool(body.isFeatured ?? body.is_featured, false);
  }
  if (!partial || has(body, 'isActive') || has(body, 'is_active')) {
    values.is_active = parseBool(body.isActive ?? body.is_active, true);
  }
  if (!partial || has(body, 'sortOrder') || has(body, 'sort_order')) {
    values.sort_order = parseSortOrder(body.sortOrder ?? body.sort_order, 10);
  }

  return { ok: errors.length === 0, values, errors };
}

function mapDbCategory(row) {
  return {
    id: row.id,
    name: row.name || '',
    nameEn: row.name_en || row.name || '',
    icon: row.icon || '',
    imageUrl: row.image_url || '',
    sortOrder: Number(row.sort_order ?? 10),
    isActive: row.is_active !== false,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null
  };
}

function mapDbProduct(row, categoryLookup = null) {
  const categoryId = row.category_id ?? null;
  const category = categoryLookup
    ? categoryLookup.get(String(categoryId)) || null
    : row.product_categories || null;

  return {
    id: row.id,
    categoryId,
    category: category?.name || '',
    categoryEn: category?.name_en || category?.name || '',
    categoryIcon: category?.icon || '',
    title: row.title || '',
    titleEn: row.title_en || row.title || '',
    price: Number(row.price ?? 0),
    priceUnit: row.price_unit || '',
    priceUnitEn: row.price_unit_en || row.price_unit || '',
    description: row.description || '',
    descriptionEn: row.description_en || row.description || '',
    imageUrl: row.image_url || '',
    badge: row.badge || '',
    isFeatured: row.is_featured === true,
    isActive: row.is_active !== false,
    sortOrder: Number(row.sort_order ?? 10),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null
  };
}

module.exports = {
  TEXT_LIMITS,
  MAX_PRICE,
  MAX_IMAGE_BYTES,
  IMAGE_RULES,
  asText,
  asLongText,
  parseBool,
  parsePrice,
  parseSortOrder,
  parseId,
  normaliseImageUrl,
  imageExtensionFor,
  validateCategoryInput,
  validateProductInput,
  mapDbCategory,
  mapDbProduct
};
