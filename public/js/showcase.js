/**
 * Homepage showcase helpers (no build step, no dependencies).
 *
 * Loaded before script.js on the pages that use it and also `require()`-able
 * from Node so the homepage rules can be unit tested (see tests/showcase.test.js).
 *
 * Rules encoded here — the homepage is a showcase, not a listing:
 *   • at most `allLimit` circulars (4–6) on the "all" tab,
 *   • at most `categoryLimit` (2–4) inside a category tab,
 *   • newest entries first (created/published date when present, else id),
 *   • the full listing always lives on jobs.html, reached through "See more".
 *
 * The payment / "add card" UI is gated separately: it is only revealed once the
 * customer has added circulars AND confirmed the selection.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.JobSathiShowcase = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var CATEGORIES = ['admin', 'education', 'health', 'finance'];

  /** Higher = newer. Prefers a real timestamp, falls back to the numeric id. */
  function jobRecency(job) {
    if (!job) return 0;
    var raw =
      job.created_at ||
      job.createdAt ||
      job.published_at ||
      job.publishedAt ||
      job.posted_at ||
      job.postedAt ||
      '';
    var ts = Date.parse(raw);
    if (!Number.isNaN(ts) && ts > 0) return ts;
    var idRaw = job.jobId != null ? job.jobId : job.id;
    var idNum = Number(String(idRaw == null ? '' : idRaw).replace(/[^\d]/g, ''));
    return Number.isFinite(idNum) ? idNum : 0;
  }

  /** Newest first, without mutating the caller's array. */
  function sortByRecency(list) {
    var copy = Array.isArray(list) ? list.slice() : [];
    copy.sort(function (a, b) {
      return jobRecency(b) - jobRecency(a);
    });
    return copy;
  }

  /** How many cards this view may render. 0 means "no limit" (listing page). */
  function limitFor(category, allLimit, categoryLimit) {
    var all = Math.max(0, Number(allLimit) || 0);
    if (!all) return 0;
    var perCategory = Math.max(0, Number(categoryLimit) || 0) || all;
    return category && category !== 'all' ? perCategory : all;
  }

  /**
   * @returns {{visible: Array, total: number, truncated: boolean, limit: number}}
   */
  function selectShowcase(list, options) {
    var opts = options || {};
    var sorted = sortByRecency(list);
    var limit = limitFor(opts.category, opts.allLimit, opts.categoryLimit);
    var visible = limit > 0 ? sorted.slice(0, limit) : sorted;
    return {
      visible: visible,
      total: sorted.length,
      truncated: limit > 0 && sorted.length > limit,
      limit: limit
    };
  }

  /** jobs.html carries the full list; keep the active filters across the jump. */
  function buildSeeMoreHref(base, options) {
    var opts = options || {};
    var params = new URLSearchParams();
    if (opts.category && opts.category !== 'all') params.set('category', opts.category);
    var query = String(opts.query == null ? '' : opts.query).trim();
    if (query) params.set('q', query.slice(0, 80));
    if (opts.status && opts.status !== 'all') params.set('status', opts.status);
    var qs = params.toString();
    return (base || 'jobs.html') + (qs ? '?' + qs : '');
  }

  /** Which parts of the cart panel may be visible. Payment is confirmation-gated. */
  function cartUiState(input) {
    var opts = input || {};
    var hasItems = Boolean(opts.hasItems);
    var confirmed = hasItems && Boolean(opts.confirmed);
    return {
      showEmpty: !hasItems,
      showList: hasItems,
      showConfirm: hasItems && !confirmed,
      showPayment: confirmed,
      checkoutEnabled: confirmed
    };
  }

  /** Whitelist the query string before it reaches the listing controls. */
  function sanitizeFilters(search) {
    var params = new URLSearchParams(String(search == null ? '' : search));
    var category = params.get('category');
    var status = params.get('status');
    var query = (params.get('q') || '').trim();
    return {
      category: CATEGORIES.indexOf(category) >= 0 ? category : null,
      status: status === 'open' || status === 'soon' ? status : null,
      query: query ? query.slice(0, 80) : null
    };
  }

  return {
    CATEGORIES: CATEGORIES,
    jobRecency: jobRecency,
    sortByRecency: sortByRecency,
    limitFor: limitFor,
    selectShowcase: selectShowcase,
    buildSeeMoreHref: buildSeeMoreHref,
    cartUiState: cartUiState,
    sanitizeFilters: sanitizeFilters
  };
});
