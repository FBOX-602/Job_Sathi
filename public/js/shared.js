/**
 * Shared browser helpers (no build step, no external dependencies).
 *
 * Loaded before script.js on every page and also `require()`-able from Node so
 * the notification contract can be unit tested (see tests/shared.browser.test.js).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.JobSathiShared = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * Notifications: the API returns canonical `title` / `message` / `order_id`.
   * Legacy aliases (`title_bn`, `body_bn`, `related_order_id`) are still read so
   * cached frontends keep working.
   */
  function normalizeNotification(row) {
    const source = row && typeof row === 'object' ? row : {};
    const title = source.title ?? source.title_bn ?? source.title_en ?? '';
    const message = source.message ?? source.body_bn ?? source.body_en ?? '';
    const orderId = source.order_id ?? source.related_order_id ?? '';
    return {
      id: source.id ?? null,
      title: String(title),
      message: String(message),
      order_id: String(orderId),
      is_read: Boolean(source.is_read),
      created_at: source.created_at ?? null
    };
  }

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** Fields that must never be written to localStorage. */
  var SENSITIVE_PROFILE_KEYS = [
    'nid',
    'dob',
    'gender',
    'sscResultOnly',
    'sscBoard',
    'sscYear',
    'hscResultOnly',
    'hscBoard',
    'hscYear',
    'gradResult',
    'gradYear',
    'gradUniversity',
    'gradSubject',
    'fatherName',
    'motherName',
    'presentVillage',
    'presentUpazila',
    'presentPostOffice',
    'presentPostCode'
  ];

  function stripSensitiveProfile(data) {
    var source = data && typeof data === 'object' ? data : {};
    var out = {};
    ['name', 'phone', 'email', 'district', 'education'].forEach(function (key) {
      if (source[key] !== undefined && source[key] !== null && String(source[key]).trim() !== '') {
        out[key] = source[key];
      }
    });
    SENSITIVE_PROFILE_KEYS.forEach(function () {
      /* intentionally dropped */
    });
    return out;
  }

  return {
    normalizeNotification: normalizeNotification,
    escapeHtml: escapeHtml,
    stripSensitiveProfile: stripSensitiveProfile,
    SENSITIVE_PROFILE_KEYS: SENSITIVE_PROFILE_KEYS
  };
});
