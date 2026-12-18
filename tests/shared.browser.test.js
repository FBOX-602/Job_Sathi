'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const shared = require('../public/js/shared.js');

/**
 * The browser helper module is loaded by every page and also required here, so
 * the notification contract and escaping rules are verified without a DOM.
 */

test('shared: canonical notification fields pass through', () => {
  const result = shared.normalizeNotification({
    id: 'n1',
    title: 'নতুন অর্ডার (JS-2026-ABCDEF0123) গৃহীত',
    message: '৩টি আইটেমসহ আপনার পেমেন্ট তথ্য জমা হয়েছে।',
    order_id: 'JS-2026-ABCDEF0123',
    is_read: false,
    created_at: '2026-12-18T10:00:00Z'
  });

  assert.equal(result.title, 'নতুন অর্ডার (JS-2026-ABCDEF0123) গৃহীত');
  assert.equal(result.message, '৩টি আইটেমসহ আপনার পেমেন্ট তথ্য জমা হয়েছে।');
  assert.equal(result.order_id, 'JS-2026-ABCDEF0123');
  assert.equal(result.is_read, false);
});

test('shared: legacy db-shaped rows still render (no blank notifications)', () => {
  const legacy = shared.normalizeNotification({
    id: 'n2',
    title_bn: 'পুরোনো শিরোনাম',
    body_bn: 'পুরোনো বার্তা',
    related_order_id: 'JS-2026-1111111111',
    is_read: 0
  });

  assert.equal(legacy.title, 'পুরোনো শিরোনাম');
  assert.equal(legacy.message, 'পুরোনো বার্তা');
  assert.equal(legacy.order_id, 'JS-2026-1111111111');
  assert.equal(legacy.is_read, false);
});

test('shared: missing fields degrade to empty strings, never undefined', () => {
  const empty = shared.normalizeNotification({ id: 'n3' });
  assert.equal(empty.title, '');
  assert.equal(empty.message, '');
  assert.equal(empty.order_id, '');
  assert.equal(empty.is_read, false);

  const nothing = shared.normalizeNotification(null);
  assert.equal(nothing.title, '');
  assert.equal(nothing.id, null);
});

test('shared: escaping neutralises stored XSS payloads', () => {
  assert.equal(shared.escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  assert.equal(shared.escapeHtml('"quoted" & \'single\''), '&quot;quoted&quot; &amp; &#39;single&#39;');
  assert.equal(shared.escapeHtml(null), '');
  assert.equal(shared.escapeHtml(undefined), '');
  assert.equal(shared.escapeHtml(0), '0');
});

test('shared: profile drafts never include NID, DOB or address details', () => {
  const draft = shared.stripSensitiveProfile({
    name: 'Rahim',
    phone: '01700000000',
    email: 'rahim@example.com',
    nid: '1234567890123',
    dob: '1995-01-01',
    presentVillage: 'Dhaka',
    gradUniversity: 'DU'
  });

  assert.deepEqual(Object.keys(draft).sort(), ['email', 'name', 'phone']);
  assert.equal(JSON.stringify(draft).includes('1234567890123'), false);
  assert.equal(JSON.stringify(draft).includes('1995-01-01'), false);
  assert.ok(shared.SENSITIVE_PROFILE_KEYS.includes('nid'));
  assert.ok(shared.SENSITIVE_PROFILE_KEYS.includes('dob'));
});
