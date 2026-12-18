'use strict';

/**
 * Homepage showcase + gated payment panel.
 *
 * Verifies the acceptance criteria against a real DOM (jsdom), not by reading
 * the code: the card cap, the See-More target, the "no job" states, and the
 * rule that no payment UI is visible until the selection is confirmed.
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

/** 12 circulars: 3 per category, newest = highest id. */
function apiJobs(count = 12) {
  const cats = ['admin', 'education', 'health', 'finance'];
  return Array.from({ length: count }, (_, i) => {
    const id = i + 1;
    return {
      id,
      jobId: `JOB-${id}`,
      title: `চাকরি ${id}`,
      titleEn: `Job ${id}`,
      org: `প্রতিষ্ঠান ${id}`,
      orgEn: `Organisation ${id}`,
      category: cats[i % cats.length],
      start: '০১ ডিসেম্বর ২০২৬',
      startEn: '01 Dec 2026',
      end: '২০ ডিসেম্বর ২০২৬',
      endEn: '20 Dec 2026',
      status: 'open',
      fee: 99 + i,
      created_at: `2026-12-${String(1 + i).padStart(2, '0')}T10:00:00Z`
    };
  });
}

async function loadPage(file, { jobs = apiJobs(), search = '', stripSamples = false } = {}) {
  const html = read(file).replace(/<script src="[^"]*"><\/script>/g, '');
  const virtualConsole = new VirtualConsole(); // silence CSS/network noise
  const dom = new JSDOM(html, {
    url: `https://job-sathi.test/${file}${search}`,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole
  });
  const window = dom.window;

  const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  window.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/api/jobs')) return json({ jobs });
    if (target.includes('/api/services')) return json({ services: [] });
    if (target.includes('/api/config')) return json({ backendReady: false });
    if (target.includes('/api/reviews')) return json({ reviews: [] });
    if (target.includes('/api/notifications')) return json({ notifications: [], unread: 0 });
    return json({});
  };
  window.matchMedia = window.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  window.scrollTo = () => {};
  window.HTMLElement.prototype.scrollIntoView = function () {};

  // Load the page's scripts in document order.
  for (const src of ['js/shared.js', 'js/showcase.js', 'script.js']) {
    let source = read(src);
    if (src === 'script.js' && stripSamples) {
      // The page ships demo circulars for offline use; remove them to exercise
      // the genuine "no data" state.
      source = source.replace(/^let jobs = \[[\s\S]*?^\];/m, 'let jobs = [];');
      assert.ok(source.includes('let jobs = [];'), 'sample data stripped');
    }
    window.eval(source);
  }
  await new Promise((resolve) => setTimeout(resolve, 80));
  return { dom, window, document: window.document };
}

function cardCount(document) {
  return document.querySelectorAll('#jobsGrid .job-card').length;
}

/** Hidden = own `hidden` flag or any hidden ancestor (CSS [hidden] disables the subtree). */
function isHidden(el) {
  if (!el) return true;
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    if (node.hidden === true || node.hasAttribute('hidden')) return true;
  }
  return false;
}

// ------------------------------------------------------------------ homepage
test('homepage renders at most 6 circulars and points "See more" at jobs.html', async () => {
  const { dom, document } = await loadPage('index.html', { jobs: apiJobs(12) });

  assert.equal(cardCount(document), 6, 'exactly six cards on the homepage');

  const note = document.querySelector('#jobsShownNote');
  assert.match(note.textContent, /১২/, 'note explains that more circulars exist');

  const seeMore = document.querySelector('#jobsSeeMore');
  assert.ok(!isHidden(seeMore), 'See more is visible');
  assert.equal(seeMore.getAttribute('href'), 'jobs.html');

  dom.window.close();
});

test('homepage shows the newest circulars first', async () => {
  const { dom, document } = await loadPage('index.html', { jobs: apiJobs(12) });
  const titles = [...document.querySelectorAll('#jobsGrid .job-card h3')].map((h) => h.textContent.trim());
  assert.deepEqual(titles.slice(0, 3), ['চাকরি 12', 'চাকরি 11', 'চাকরি 10']);
  dom.window.close();
});

test('category tabs cap at 4 circulars and carry the filter to jobs.html', async () => {
  const { dom, document } = await loadPage('index.html', { jobs: apiJobs(12) });

  const educationChip = document.querySelector('.job-chip[data-cat="education"]');
  educationChip.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(cardCount(document), 3, 'three education circulars exist, cap is four');
  assert.ok(cardCount(document) <= 4, 'a category tab never shows more than four cards');
  assert.ok(educationChip.classList.contains('is-active'));
  assert.equal(educationChip.getAttribute('aria-selected'), 'true');
  assert.equal(document.querySelector('#jobsSeeMore').getAttribute('href'), 'jobs.html?category=education');

  dom.window.close();
});

test('search on the homepage keeps the cap and passes the query along', async () => {
  const { dom, document } = await loadPage('index.html', { jobs: apiJobs(12) });
  const input = document.querySelector('#searchInput');
  input.value = 'চাকরি 1';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(cardCount(document) <= 6);
  const href = document.querySelector('#jobsSeeMore').getAttribute('href');
  assert.match(href, /q=/);
  dom.window.close();
});

test('zero circulars shows the "nothing yet" state and hides See more', async () => {
  const { dom, document } = await loadPage('index.html', { jobs: [], stripSamples: true });

  assert.equal(cardCount(document), 0, 'no cards when there is no data');
  const empty = document.querySelector('#emptyState');
  assert.ok(!isHidden(empty), 'empty state is visible');
  assert.match(empty.textContent, /প্রকাশিত হয়নি/, 'explains that nothing is published yet');
  assert.ok(isHidden(document.querySelector('#jobsSeeMore')), 'See more hidden when there is nothing to see');
  dom.window.close();
});

test('a single circular renders one card without breaking the grid', async () => {
  const { dom, document } = await loadPage('index.html', { jobs: apiJobs(1) });
  assert.equal(cardCount(document), 1);
  assert.ok(!isHidden(document.querySelector('#jobsSeeMore')), 'See more still available');
  dom.window.close();
});

// --------------------------------------------------- payment / "add card" UI
test('payment UI is hidden on first load', async () => {
  const { dom, document } = await loadPage('index.html');
  assert.ok(isHidden(document.querySelector('#cartPaymentCard')), 'payment card hidden by default');
  assert.ok(isHidden(document.querySelector('#checkoutBtn')), 'checkout button not visible on first paint');
  assert.ok(!isHidden(document.querySelector('#sideCartEmpty')), 'empty state shown');
  dom.window.close();
});

test('adding a circular reveals the confirm step but NOT the payment UI', async () => {
  const { dom, document } = await loadPage('index.html');

  document.querySelector('#jobsGrid .job-card [data-cart-job]').dispatchEvent(
    new dom.window.MouseEvent('click', { bubbles: true })
  );
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(isHidden(document.querySelector('#cartPaymentCard')), 'payment card still hidden after adding');
  assert.ok(!isHidden(document.querySelector('#cartConfirmBtn')), 'confirm button appears');
  assert.ok(isHidden(document.querySelector('#checkoutBtn')), 'checkout still hidden');

  dom.window.close();
});

test('confirming the selection reveals the payment card and enables checkout', async () => {
  const { dom, document } = await loadPage('index.html');

  document.querySelector('#jobsGrid .job-card [data-cart-job]').dispatchEvent(
    new dom.window.MouseEvent('click', { bubbles: true })
  );
  await new Promise((r) => setTimeout(r, 20));

  document.querySelector('#cartConfirmBtn').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(!isHidden(document.querySelector('#cartPaymentCard')), 'payment card visible after confirm');
  assert.ok(!isHidden(document.querySelector('#checkoutBtn')), 'checkout visible after confirm');
  assert.equal(document.querySelector('#checkoutBtn').disabled, false);
  assert.ok(isHidden(document.querySelector('#cartConfirmBtn')), 'confirm button consumed');
  assert.match(document.querySelector('#sideCartTotal').textContent, /[৳]/);

  dom.window.close();
});

test('changing the selection after confirming hides the payment UI again', async () => {
  const { dom, document } = await loadPage('index.html');

  document.querySelector('#jobsGrid .job-card [data-cart-job]').dispatchEvent(
    new dom.window.MouseEvent('click', { bubbles: true })
  );
  document.querySelector('#cartConfirmBtn').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!isHidden(document.querySelector('#cartPaymentCard')));

  document.querySelector('#sideCartItems [data-remove-cart]').dispatchEvent(
    new dom.window.MouseEvent('click', { bubbles: true })
  );
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(isHidden(document.querySelector('#cartPaymentCard')), 'payment card hidden after the cart changed');
  assert.ok(!isHidden(document.querySelector('#sideCartEmpty')));
  dom.window.close();
});

test('clicking checkout without confirming does nothing', async () => {
  const { dom, document } = await loadPage('index.html');
  const btn = document.querySelector('#checkoutBtn');
  btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(isHidden(document.querySelector('#checkoutModal')), 'no checkout modal without confirmation');
  dom.window.close();
});

// -------------------------------------------------------------- listing page
test('jobs.html still lists everything and keeps filters working', async () => {
  const { dom, document } = await loadPage('jobs.html', { jobs: apiJobs(12) });

  assert.equal(cardCount(document), 12, 'the listing page is not capped');

  const search = document.querySelector('#searchInput');
  search.value = 'চাকরি 3';
  search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cardCount(document), 1, 'search still filters (exactly one match)');

  const category = document.querySelector('#categoryFilter');
  category.value = 'health';
  category.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  search.value = '';
  search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cardCount(document), 3, 'category filter still works (3 health circulars)');

  dom.window.close();
});

test('jobs.html preset from ?category= shows that category only', async () => {
  const page = await loadPage('jobs.html', { jobs: apiJobs(12), search: '?category=education&q=' });
  assert.equal(page.document.querySelector('#categoryFilter').value, 'education');
  assert.equal(cardCount(page.document), 3);
  page.dom.window.close();
});

test('homepage honours ?category= by preselecting the tab', async () => {
  const page = await loadPage('index.html', { jobs: apiJobs(12), search: '?category=finance' });
  const chip = page.document.querySelector('.job-chip[data-cat="finance"]');
  assert.ok(chip.classList.contains('is-active'));
  assert.equal(cardCount(page.document), 3);
  page.dom.window.close();
});

test('an unknown ?category= value is ignored', async () => {
  const page = await loadPage('jobs.html', { jobs: apiJobs(12), search: '?category=../../etc/passwd' });
  assert.equal(page.document.querySelector('#categoryFilter').value, 'all');
  assert.equal(cardCount(page.document), 12);
  page.dom.window.close();
});
