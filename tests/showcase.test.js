'use strict';

/**
 * Pure rules behind the homepage showcase (public/js/showcase.js).
 * The DOM behaviour is covered in tests/homepage.dom.test.js.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const showcase = require('../public/js/showcase');

const CATS = ['admin', 'education', 'health', 'finance'];

function makeJobs(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    jobId: `JOB-${i + 1}`,
    category: CATS[i % CATS.length]
  }));
}

test('limitFor: 6 on the "all" tab, 4 inside a category tab', () => {
  assert.equal(showcase.limitFor('all', 6, 4), 6);
  assert.equal(showcase.limitFor('education', 6, 4), 4);
  assert.equal(showcase.limitFor(undefined, 6, 4), 6);
});

test('limitFor: no limit when the page does not ask for a showcase', () => {
  assert.equal(showcase.limitFor('all'), 0);
  assert.equal(showcase.limitFor('education', 0, 4), 0);
});

test('limitFor: a missing category limit falls back to the overall limit', () => {
  assert.equal(showcase.limitFor('health', 6, undefined), 6);
});

test('selectShowcase caps the list and reports truncation', () => {
  const jobs = makeJobs(12);
  const result = showcase.selectShowcase(jobs, { category: 'all', allLimit: 6, categoryLimit: 4 });
  assert.equal(result.visible.length, 6);
  assert.equal(result.total, 12);
  assert.equal(result.truncated, true);
  assert.equal(result.limit, 6);
});

test('selectShowcase never pads or invents entries', () => {
  const result = showcase.selectShowcase(makeJobs(2), { category: 'all', allLimit: 6, categoryLimit: 4 });
  assert.equal(result.visible.length, 2);
  assert.equal(result.truncated, false);
  assert.equal(result.total, 2);
});

test('selectShowcase leaves the listing page uncapped when no limit is set', () => {
  const result = showcase.selectShowcase(makeJobs(12), { category: 'all' });
  assert.equal(result.visible.length, 12);
  assert.equal(result.truncated, false);
});

test('selectShowcase does not mutate the input array', () => {
  const jobs = makeJobs(5);
  const snapshot = jobs.map((j) => j.id);
  showcase.selectShowcase(jobs, { category: 'all', allLimit: 2 });
  assert.deepEqual(jobs.map((j) => j.id), snapshot);
});

test('sortByRecency prefers real timestamps, then numeric ids (newest first)', () => {
  const dated = [
    { id: 1, created_at: '2026-11-01T00:00:00Z' },
    { id: 2, created_at: '2026-12-01T00:00:00Z' },
    { id: 3, created_at: '2026-10-01T00:00:00Z' }
  ];
  assert.deepEqual(showcase.sortByRecency(dated).map((j) => j.id), [2, 1, 3]);

  const legacy = [{ id: 3 }, { id: 20 }, { id: 9 }];
  assert.deepEqual(showcase.sortByRecency(legacy).map((j) => j.id), [20, 9, 3]);
});

test('sortByRecency tolerates junk rows instead of throwing', () => {
  const messy = [null, {}, { id: 'abc' }, { id: 5 }];
  const sorted = showcase.sortByRecency(messy);
  assert.equal(sorted.length, 4);
  assert.equal(sorted[0].id, 5, 'the only identifiable row comes first');
});

test('jobRecency handles ISO dates, job codes and missing data', () => {
  assert.ok(showcase.jobRecency({ created_at: '2026-12-01T00:00:00Z' }) > 0);
  assert.equal(showcase.jobRecency({ published_at: 'not-a-date', jobId: 'JOB-7' }), 7);
  assert.equal(showcase.jobRecency({}), 0);
  assert.equal(showcase.jobRecency(null), 0);
});

test('buildSeeMoreHref: plain listing for the "all" tab', () => {
  assert.equal(showcase.buildSeeMoreHref('jobs.html', { category: 'all', status: 'all' }), 'jobs.html');
  assert.equal(showcase.buildSeeMoreHref('jobs.html', {}), 'jobs.html');
});

test('buildSeeMoreHref carries category, query and status', () => {
  assert.equal(showcase.buildSeeMoreHref('jobs.html', { category: 'education' }), 'jobs.html?category=education');
  assert.equal(
    showcase.buildSeeMoreHref('jobs.html', { category: 'health', query: ' nurse ', status: 'open' }),
    'jobs.html?category=health&q=nurse&status=open'
  );
});

test('buildSeeMoreHref trims and caps the query string', () => {
  const href = showcase.buildSeeMoreHref('jobs.html', { query: `  ${'x'.repeat(200)}  ` });
  const q = new URL(href, 'https://x.test').searchParams.get('q');
  assert.equal(q.length, 80);
});

test('cartUiState: nothing visible but the empty state on first paint', () => {
  assert.deepEqual(showcase.cartUiState({ hasItems: false, confirmed: false }), {
    showEmpty: true,
    showList: false,
    showConfirm: false,
    showPayment: false,
    checkoutEnabled: false
  });
});

test('cartUiState: items without confirmation expose the review step only', () => {
  const state = showcase.cartUiState({ hasItems: true, confirmed: false });
  assert.equal(state.showConfirm, true);
  assert.equal(state.showPayment, false, 'no payment UI before confirmation');
  assert.equal(state.checkoutEnabled, false);
});

test('cartUiState: confirmation reveals the payment card', () => {
  const state = showcase.cartUiState({ hasItems: true, confirmed: true });
  assert.equal(state.showPayment, true);
  assert.equal(state.checkoutEnabled, true);
  assert.equal(state.showConfirm, false);
});

test('cartUiState: a stale confirmation cannot show payment for an empty cart', () => {
  const state = showcase.cartUiState({ hasItems: false, confirmed: true });
  assert.equal(state.showPayment, false);
  assert.equal(state.checkoutEnabled, false);
});

test('sanitizeFilters accepts only known values', () => {
  assert.deepEqual(showcase.sanitizeFilters('?category=education&status=open&q=teacher'), {
    category: 'education',
    status: 'open',
    query: 'teacher'
  });
  assert.deepEqual(showcase.sanitizeFilters('?category=DROP+TABLE&status=paid&q=%20%20'), {
    category: null,
    status: null,
    query: null
  });
  assert.deepEqual(showcase.sanitizeFilters(''), { category: null, status: null, query: null });
});

test('sanitizeFilters caps the query length', () => {
  const filters = showcase.sanitizeFilters(`?q=${'y'.repeat(300)}`);
  assert.equal(filters.query.length, 80);
});
