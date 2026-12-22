'use strict';

/**
 * Product catalogue — validation and mapping (pure functions).
 * The database-touching behaviour lives in tests/products.api.test.js.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  imageExtensionFor,
  mapDbCategory,
  mapDbProduct,
  normaliseImageUrl,
  parseId,
  parsePrice,
  validateCategoryInput,
  validateProductInput
} = require('../lib/products');

test('parseId accepts digits only and rejects anything else', () => {
  assert.equal(parseId('12'), 12);
  assert.equal(parseId(7), 7);
  assert.equal(parseId(''), null);
  assert.equal(parseId('0'), null);
  assert.equal(parseId('1.5'), null);
  assert.equal(parseId('abc'), null);
  assert.equal(parseId("1' or 1=1"), null);
  assert.equal(parseId(undefined), null);
});

test('parsePrice strips ৳/commas and rejects negatives and garbage', () => {
  assert.equal(parsePrice('৳ 1,299'), 1299);
  assert.equal(parsePrice('99.4'), 99);
  assert.equal(parsePrice(''), 0);
  assert.equal(parsePrice('0'), 0);
  assert.equal(parsePrice('-5'), null);
  assert.equal(parsePrice('12ab'), null);
  assert.equal(parsePrice('99999999'), null);
});

test('image URLs must be absolute http(s) — no javascript: or data:', () => {
  assert.equal(normaliseImageUrl('https://cdn.example.com/a.png'), 'https://cdn.example.com/a.png');
  assert.equal(normaliseImageUrl(''), '');
  assert.equal(normaliseImageUrl('javascript:alert(1)'), null);
  assert.equal(normaliseImageUrl('data:image/png;base64,xxx'), null);
  assert.equal(normaliseImageUrl('/assets/brand/icon.png'), null);
});

test('category validation requires a name and normalises the rest', () => {
  const bad = validateCategoryInput({ name: '   ' });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].field, 'name');

  const good = validateCategoryInput({ name: '  চাকরি  ', nameEn: 'Jobs', icon: '🎯', sortOrder: '3', isActive: 'false' });
  assert.equal(good.ok, true);
  assert.deepEqual(good.values, {
    name: 'চাকরি',
    name_en: 'Jobs',
    icon: '🎯',
    image_url: '',
    sort_order: 3,
    is_active: false
  });

  const patched = validateCategoryInput({ isActive: true }, { partial: true });
  assert.equal(patched.ok, true);
  assert.deepEqual(patched.values, { is_active: true });
});

test('product validation: title, price, category id and defaults', () => {
  const missing = validateProductInput({ price: '99' });
  assert.equal(missing.ok, false);
  assert.equal(missing.errors[0].field, 'title');

  const badPrice = validateProductInput({ title: 'X', price: 'ten' });
  assert.equal(badPrice.ok, false);
  assert.equal(badPrice.errors[0].field, 'price');

  const created = validateProductInput({
    title: '  আবেদন সহায়তা ',
    titleEn: 'Application support',
    categoryId: '5',
    price: '২৫০'
  });
  assert.equal(created.ok, false, 'Bangla digits are not a number');

  const ok = validateProductInput({ title: 'আবেদন সহায়তা', categoryId: '5', price: '250', badge: 'জনপ্রিয়' });
  assert.equal(ok.ok, true);
  assert.equal(ok.values.title, 'আবেদন সহায়তা');
  assert.equal(ok.values.category_id, 5);
  assert.equal(ok.values.price, 250);
  assert.equal(ok.values.is_active, true, 'new products are visible by default');
  assert.equal(ok.values.is_featured, false);
  assert.equal(ok.values.sort_order, 10);

  const noCategory = validateProductInput({ title: 'X', categoryId: '', price: 0 });
  assert.equal(noCategory.ok, true);
  assert.equal(noCategory.values.category_id, null, 'empty select means "no category"');

  const partial = validateProductInput({ isActive: false }, { partial: true });
  assert.deepEqual(partial.values, { is_active: false });
});

test('imageExtensionFor sniffs real magic bytes, not the declared type', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP')]);
  const gif = Buffer.from('GIF89a');

  assert.equal(imageExtensionFor('image/png', png), 'png');
  assert.equal(imageExtensionFor('image/jpeg', jpg), 'jpg');
  assert.equal(imageExtensionFor('image/webp', webp), 'webp');
  assert.equal(imageExtensionFor('image/png', jpg), null, 'type must match content');
  assert.equal(imageExtensionFor('image/gif', gif), null, 'gif is not allowed');
});

test('mapDbProduct joins the category and coerces booleans/prices', () => {
  const lookup = new Map([['5', { id: 5, name: 'চাকরি', name_en: 'Jobs', icon: '🎯' }]]);
  const mapped = mapDbProduct(
    {
      id: 3,
      category_id: 5,
      title: 'সহায়তা',
      price: '199',
      is_featured: true,
      is_active: null,
      sort_order: '2'
    },
    lookup
  );

  assert.equal(mapped.id, 3);
  assert.equal(mapped.category, 'চাকরি');
  assert.equal(mapped.categoryEn, 'Jobs');
  assert.equal(mapped.categoryIcon, '🎯');
  assert.equal(mapped.price, 199);
  assert.equal(mapped.isFeatured, true);
  assert.equal(mapped.isActive, true, 'NULL is_active is treated as visible, matching /api/services');
  assert.equal(mapped.sortOrder, 2);
  assert.equal(mapped.titleEn, 'সহায়তা', 'English title falls back to the Bangla one');
});

test('mapDbCategory exposes the panel shape', () => {
  const mapped = mapDbCategory({ id: 9, name: 'ক্যাটাগরি', name_en: 'Category', icon: '📦', is_active: false });
  assert.deepEqual(
    { id: mapped.id, name: mapped.name, nameEn: mapped.nameEn, icon: mapped.icon, isActive: mapped.isActive },
    { id: 9, name: 'ক্যাটাগরি', nameEn: 'Category', icon: '📦', isActive: false }
  );
});
