'use strict';

/**
 * Header / navbar contract.
 *
 * The header is duplicated on every page, so this asserts it against a real DOM
 * (jsdom) rather than by reading the markup: the six centre links in order, the
 * four right-hand actions, and the behaviour behind them (mobile drawer,
 * profile dropdown, logged-out vs logged-in swap).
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

async function loadPage(file) {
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
  window.fetch = async () => json({ jobs: [], services: [], reviews: [], notifications: [], unread: 0, backendReady: false });
  window.matchMedia = window.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  window.scrollTo = () => {};
  window.HTMLElement.prototype.scrollIntoView = function () {};

  for (const src of ['js/shared.js', 'js/showcase.js', 'script.js']) {
    window.eval(read(src));
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  return { dom, window, document: window.document };
}

const PAGES = ['index.html', 'jobs.html', 'services.html', 'how-it-works.html', 'faq.html', 'profile.html', 'products.html'];

const EXPECTED_LINKS = [
  ['index.html', 'হোম'],
  ['jobs.html', 'চাকরির বিজ্ঞপ্তি'],
  ['products.html', 'প্রোডাক্ট'],
  ['services.html', 'সার্ভিস'],
  ['how-it-works.html', 'যেভাবে কাজ করে'],
  ['faq.html', 'সাধারণ প্রশ্ন']
];

for (const page of PAGES) {
  test(`${page}: header has the six centre links in the agreed order`, async () => {
    const { dom, document } = await loadPage(page);
    const links = Array.from(document.querySelectorAll('#mainNav a'));

    assert.equal(links.length, 6, 'exactly six menu items');
    assert.deepEqual(
      links.map((a) => a.getAttribute('href')),
      EXPECTED_LINKS.map(([href]) => href),
      'menu hrefs and order'
    );
    assert.deepEqual(
      links.map((a) => a.textContent.trim()),
      EXPECTED_LINKS.map(([, label]) => label),
      'Bangla labels and order'
    );

    const labels = links.map((a) => a.textContent.trim()).join(' ');
    assert.ok(!labels.includes('ড্যাশবোর্ড'), 'the old dashboard item is gone');

    // every link is translated, so the EN toggle cannot leave Bangla behind
    links.forEach((a, i) => assert.ok(a.dataset.i18n, `link ${i} has an i18n key`));
    dom.window.close();
  });

  test(`${page}: header actions are cart, language, login and profile menu`, async () => {
    const { dom, document, window } = await loadPage(page);
    const actions = document.querySelector('.nav-actions');
    assert.ok(actions, 'actions container exists');

    const cart = actions.querySelector('#navCartBtn');
    assert.ok(cart, 'cart button');
    assert.ok(cart.querySelector('#navCartCount'), 'cart count badge lives inside the cart button');

    assert.ok(actions.querySelector('#langToggle'), 'language toggle');

    const cta = actions.querySelector('#navAuthCta');
    assert.ok(cta, 'login / signup button');
    assert.ok(/লগইন/.test(cta.textContent), 'logged out: shows লগইন / সাইন আপ');
    assert.equal(cta.hidden, false, 'logged out: login button visible');

    const wrap = actions.querySelector('#navProfileWrap');
    assert.ok(wrap, 'profile wrapper');
    assert.equal(wrap.hidden, false, 'profile dropdown is always available (fourth action)');
    assert.equal(actions.querySelectorAll('.nav-pill, .nav-profile').length >= 4, true, 'four right-hand controls');
    assert.ok(wrap.querySelector('#navProfileBtn'), 'profile trigger');
    assert.ok(/আমার প্রোফাইল/.test(wrap.querySelector('#navProfileBtn').textContent), 'profile trigger label');
    const logout = wrap.querySelector('#navProfileMenu #navLogoutBtn');
    assert.ok(logout, 'logout lives inside the profile menu');
    assert.equal(logout.hidden, true, 'logged out: no logout item');

    // logged in → profile menu replaces the login button
    window.authSession = { access_token: 'test-token' };
    window.updateHeaderAuthUI();
    assert.equal(cta.hidden, true, 'logged in: login button hidden');
    assert.equal(wrap.querySelector('#navLogoutBtn').hidden, false, 'logged in: logout item shown');

    // dropdown opens, then closes with Escape
    const btn = wrap.querySelector('#navProfileBtn');
    const menu = wrap.querySelector('#navProfileMenu');
    assert.equal(menu.hidden, true, 'menu starts closed');
    btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.equal(menu.hidden, false, 'click opens the menu');
    assert.equal(btn.getAttribute('aria-expanded'), 'true', 'aria-expanded mirrors state');
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(menu.hidden, true, 'Escape closes the menu');
    assert.equal(btn.getAttribute('aria-expanded'), 'false', 'aria-expanded resets');

    dom.window.close();
  });

  test(`${page}: the hamburger opens and closes the mobile shell`, async () => {
    const { dom, window, document } = await loadPage(page);
    const toggle = document.querySelector('#menuToggle');
    const shell = document.querySelector('#navShell');

    assert.ok(toggle, 'hamburger exists');
    assert.ok(shell, 'nav shell exists');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'starts collapsed');

    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.ok(shell.classList.contains('open'), 'first tap opens the shell');
    assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'aria-expanded true when open');

    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.ok(!shell.classList.contains('open'), 'second tap closes the shell');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'aria-expanded false when closed');

    // a menu link closes the drawer so the next page is not left with it open
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    document.querySelector('#mainNav a').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.ok(!shell.classList.contains('open'), 'following a link closes the drawer');

    dom.window.close();
  });
}

test('products.html: the new nav item points at a real page with its own hooks', async () => {
  const { dom, document } = await loadPage('products.html');
  assert.equal(document.querySelector('h1').textContent.trim().length > 0, true, 'has a heading');
  assert.ok(document.querySelector('#productsGrid'), 'product grid');
  assert.ok(document.querySelector('#productsFallback'), 'fallback note for an empty catalogue');
  const active = document.querySelector('#mainNav a.active');
  assert.ok(active, 'one menu item is marked active');
  assert.equal(active.getAttribute('href'), 'products.html', 'প্রোডাক্ট is the active item');
  dom.window.close();
});

test('legal pages keep a working header with the new product link', async () => {
  for (const page of ['privacy.html', 'terms.html']) {
    const html = read(page);
    assert.ok(html.includes('href="products.html"'), `${page} links to products`);
    assert.ok(html.includes('id="mainNav"'), `${page} keeps its nav`);
  }
});
