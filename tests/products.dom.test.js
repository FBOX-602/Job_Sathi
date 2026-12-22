'use strict';

/**
 * Public “প্রোডাক্ট” page + admin product manager markup.
 *
 * The public page is driven by /api/products, so this asserts the rendered DOM
 * (cards, category filters, empty state) rather than the source.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function read(file) {
  return fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
}

const CATEGORIES = [
  { id: 1, name: 'সরকারি চাকরি', nameEn: 'Govt Jobs', icon: '🎯', isActive: true },
  { id: 2, name: 'সিভি সার্ভিস', nameEn: 'CV Service', icon: '📄', isActive: true }
];

const PRODUCTS = [
  {
    id: 10,
    categoryId: 1,
    category: 'সরকারি চাকরি',
    categoryEn: 'Govt Jobs',
    categoryIcon: '🎯',
    title: 'আবেদন সহায়তা',
    titleEn: 'Application support',
    price: 99,
    priceUnit: '/ প্রতি আবেদন',
    priceUnitEn: '/ application',
    description: 'একটি চাকরির আবেদন প্রস্তুত করে দেওয়া হয়।',
    descriptionEn: 'We prepare one job application for you.',
    imageUrl: 'https://cdn.example.com/a.png',
    badge: 'জনপ্রিয়',
    isFeatured: true,
    isActive: true
  },
  {
    id: 11,
    categoryId: 2,
    category: 'সিভি সার্ভিস',
    categoryEn: 'CV Service',
    categoryIcon: '📄',
    title: 'প্রফেশনাল সিভি',
    titleEn: 'Professional CV',
    price: 299,
    priceUnit: '/ প্রতি সিভি',
    description: 'ATS-বান্ধব সিভি।',
    imageUrl: '',
    isActive: true
  }
];

async function loadPage(file, { products = PRODUCTS, categories = CATEGORIES, fail = false } = {}) {
  const html = read(file).replace(/<script src="[^"]*"><\/script>/g, '');
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM(html, {
    url: `https://job-sathi.test/${file}`,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole
  });
  const window = dom.window;

  const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  window.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/api/products')) {
      if (fail) throw new Error('network down');
      return json({ products, categories });
    }
    if (target.includes('/api/product-categories')) return json({ categories });
    if (target.includes('/api/jobs')) return json({ jobs: [] });
    if (target.includes('/api/services')) return json({ services: [] });
    return json({});
  };
  window.matchMedia = window.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  window.scrollTo = () => {};
  window.HTMLElement.prototype.scrollIntoView = function () {};

  for (const src of ['js/shared.js', 'js/showcase.js', 'script.js']) {
    window.eval(read(src));
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  return { dom, window, document: window.document };
}

test('products page renders one card per active product with price, category and image', async () => {
  const { dom, document } = await loadPage('products.html');
  const cards = document.querySelectorAll('#productsGrid .product-card');
  assert.equal(cards.length, PRODUCTS.length);

  const first = cards[0];
  assert.match(first.textContent, /আবেদন সহায়তা/);
  assert.match(first.textContent, /সরকারি চাকরি/, 'category chip');
  assert.match(first.textContent, /৯৯/, 'price is shown in Bangla digits');
  assert.match(first.textContent, /জনপ্রিয়/, 'badge');
  assert.ok(first.classList.contains('is-featured'));
  assert.equal(first.querySelector('.product-img').getAttribute('src'), 'https://cdn.example.com/a.png');

  const second = cards[1];
  assert.ok(second.querySelector('.product-img--fallback'), 'no image → icon placeholder instead of a broken <img>');

  const cta = first.querySelector('a.product-cta');
  assert.ok(cta, 'order button');
  assert.match(cta.getAttribute('href'), /^https:\/\/wa\.me\//);
  assert.match(decodeURIComponent(cta.getAttribute('href')), /আবেদন সহায়তা/, 'the WhatsApp message names the product');

  assert.equal(document.querySelector('#productsFallback').hidden, true, 'no empty state when products exist');
  dom.window.close();
});

test('category filters narrow the grid and track the active chip', async () => {
  const { dom, window, document } = await loadPage('products.html');
  const filters = document.querySelectorAll('#productFilters .product-filter');
  assert.equal(filters.length, 3, 'সব + two categories');
  assert.equal(filters[0].textContent.trim(), 'সব');
  assert.ok(filters[0].classList.contains('is-active'), 'সব is selected first');

  filters[2].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const cards = document.querySelectorAll('#productsGrid .product-card');
  assert.equal(cards.length, 1);
  assert.match(cards[0].textContent, /প্রফেশনাল সিভি/);
  assert.ok(document.querySelectorAll('#productFilters .product-filter')[2].classList.contains('is-active'));
  dom.window.close();
});

test('an empty catalogue shows the honest empty state instead of fake cards', async () => {
  const { dom, document } = await loadPage('products.html', { products: [], categories: [] });
  assert.equal(document.querySelectorAll('#productsGrid .product-card').length, 0);
  const fallback = document.querySelector('#productsFallback');
  assert.equal(fallback.hidden, false);
  assert.match(fallback.textContent, /কোনো প্রোডাক্ট/);
  assert.equal(document.querySelector('#productFilters').hidden, true, 'no filters without categories');
  dom.window.close();
});

test('a failed request explains itself instead of staying blank', async () => {
  const { dom, document } = await loadPage('products.html', { fail: true });
  const fallback = document.querySelector('#productsFallback');
  assert.equal(fallback.hidden, false);
  assert.match(fallback.textContent, /রিফ্রেশ/);
  dom.window.close();
});

test('admin-products.html ships the sidebar, category form and product form', async () => {
  const html = read('admin-products.html');
  for (const id of [
    'adpGate',
    'panel-products',
    'panel-new-product',
    'panel-categories',
    'adpCatForm',
    'adpCatName',
    'adpProdForm',
    'adpProdCategory',
    'adpProdPrice',
    'adpProdFile',
    'adpProdRows',
    'adpCatRows'
  ]) {
    assert.ok(html.includes(`id="${id}"`), `#${id} exists`);
  }
  assert.ok(html.includes('/js/admin-products.js'), 'panel script is wired');
  assert.match(html, /data-panel="categories"[\s\S]*?ক্যাটাগরি/, 'sidebar lists the প্রোডাক্ট group');
  assert.ok(html.includes('noindex'), 'the panel is not indexable');
});

test('admin panel shows the sign-in gate and hides the data until a session exists', async () => {
  const html = read('admin-products.html').replace(/<script src="[^"]*"><\/script>/g, '');
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM(html, {
    url: 'https://job-sathi.test/admin-products.html',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole
  });
  const window = dom.window;
  window.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' });
  window.scrollTo = () => {};
  window.eval(read('js/admin-products.js'));
  await new Promise((resolve) => setTimeout(resolve, 60));

  const document = window.document;
  assert.equal(document.querySelector('#adpGate').hidden, false, 'gate is visible without a session');
  assert.equal(document.querySelector('#adpBody').hidden, true, 'no catalogue is rendered before sign-in');
  dom.window.close();
});
