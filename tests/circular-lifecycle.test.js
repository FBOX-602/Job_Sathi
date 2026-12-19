'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseCircularDate,
  classifyCircular,
  summariseCirculars,
  buildCircularAlerts,
  dhakaParts,
  STATUS
} = require('../lib/circularLifecycle');

// 2026-12-20 00:00 Dhaka == 2026-12-19T18:00Z
const at = (iso) => Date.parse(iso);

test('parses the formats the admin panel and administrators actually write', () => {
  const expected = '2026-12-20';
  const samples = [
    '২০ ডিসেম্বর ২০২৬',
    '20 Dec 2026',
    '20 December, 2026',
    'Dec 20, 2026',
    '2026-12-20',
    '20/12/2026',
    '20-12-2026',
    '২০/১২/২০২৬',
    '20261220',
    'আবেদন শেষ: 20 Dec 2026'
  ];
  for (const sample of samples) {
    const parsed = parseCircularDate(sample);
    assert.ok(parsed, `should parse: ${sample}`);
    assert.equal(parsed.ymd, expected, `wrong date for: ${sample}`);
  }
});

test('rejects impossible and empty dates instead of guessing', () => {
  assert.equal(parseCircularDate('৩১ ফেব্রুয়ারি ২০২৬'), null);
  assert.equal(parseCircularDate('31 Feb 2026'), null);
  assert.equal(parseCircularDate(''), null);
  assert.equal(parseCircularDate('শীঘ্রই আসছে'), null);
  assert.equal(parseCircularDate(null), null);
});

test('Bangla month spelling variants match (য় vs য+nukta)', () => {
  assert.equal(parseCircularDate('১ ফেব্রুয়ারি ২০২৭').ymd, '2027-02-01');
  assert.equal(parseCircularDate('১ ফেব্রুয়ারি ২০২৭').ymd, '2027-02-01');
});

test('the deadline day counts in Dhaka: 23:59:59 is still open, midnight is expired', () => {
  const row = { id: 1, title: 'x', end_date: '২০ ডিসেম্বর ২০২৬', start_date: '১ ডিসেম্বর ২০২৬' };

  // 2026-12-20 23:00 Dhaka — last hours of the deadline day
  const lateEvening = classifyCircular(row, at('2026-12-20T17:00:00Z'));
  assert.equal(lateEvening.status, STATUS.EXPIRING_SOON);
  assert.equal(lateEvening.expired, false);

  // 2026-12-21 00:00:30 Dhaka — one breath past the deadline
  const afterMidnight = classifyCircular(row, at('2026-12-20T18:00:30Z'));
  assert.equal(afterMidnight.status, STATUS.EXPIRED);
  assert.equal(afterMidnight.expired, true);
});

test('statuses cover upcoming, active and expiring soon', () => {
  const upcoming = classifyCircular(
    { id: 2, start_date: '2027-01-05', end_date: '2027-01-20' },
    at('2026-12-19T06:00:00Z')
  );
  assert.equal(upcoming.status, STATUS.UPCOMING);

  const active = classifyCircular({ id: 3, end_date: '2027-01-20' }, at('2026-12-19T06:00:00Z'));
  assert.equal(active.status, STATUS.ACTIVE);

  const soon = classifyCircular({ id: 4, end_date: '2026-12-20' }, at('2026-12-20T06:00:00Z'));
  assert.equal(soon.status, STATUS.EXPIRING_SOON);
  assert.ok(soon.hoursLeft > 0 && soon.hoursLeft <= 24);
});

test('posts without a readable end date are flagged, never silently expired', () => {
  const item = classifyCircular({ id: 5, end_date: 'শীঘ্রই' }, Date.now());
  assert.equal(item.status, STATUS.UNSCHEDULED);
  assert.equal(item.endDateParsed, false);
  assert.equal(item.expired, false);
});

test('closed and archived posts stop alerting but keep their expiry facts', () => {
  const base = { id: 6, end_date: '2026-12-01' };
  const closed = classifyCircular({ ...base, is_active: false, closed_at: '2026-12-02T00:00:00Z' }, at('2026-12-19T06:00:00Z'));
  assert.equal(closed.status, STATUS.CLOSED);
  assert.equal(closed.expired, true);

  const archived = classifyCircular({ ...base, archived_at: '2026-12-02T00:00:00Z' }, at('2026-12-19T06:00:00Z'));
  assert.equal(archived.status, STATUS.ARCHIVED);
});

test('summary counts every bucket', () => {
  const now = at('2026-12-20T06:00:00Z');
  const rows = [
    { id: 1, end_date: '2026-12-25' }, // active
    { id: 2, end_date: '2026-12-20' }, // expiring soon
    { id: 3, end_date: '2026-12-01' }, // expired
    { id: 4, start_date: '2027-02-01', end_date: '2027-02-20' }, // upcoming
    { id: 5, end_date: '' }, // unscheduled
    { id: 6, end_date: '2026-12-01', is_active: false }, // closed
    { id: 7, end_date: '2026-12-01', archived_at: '2026-12-02T00:00:00Z' } // archived
  ];
  const summary = summariseCirculars(rows.map((row) => classifyCircular(row, now)));
  assert.deepEqual(summary, {
    total: 7,
    active: 1,
    expiringSoon: 1,
    expired: 1,
    upcoming: 1,
    unscheduled: 1,
    closed: 1,
    archived: 1,
    open: 3
  });
});

test('alerts are idempotent per circular + kind + deadline', () => {
  const now = at('2026-12-20T06:00:00Z');
  const items = [
    { id: 1, end_date: '2026-12-20' }, // expiring soon
    { id: 2, end_date: '2026-12-01' }, // expired
    { id: 3, end_date: '2026-12-01', is_active: false } // closed: no alert
  ].map((row) => classifyCircular(row, now));

  const alerts = buildCircularAlerts(items);
  assert.deepEqual(
    alerts.map((a) => `${a.circularId}:${a.kind}:${a.dueKey}`).sort(),
    ['1:expiring_soon:2026-12-20', '2:expired:2026-12-01']
  );

  // Running the scan again produces the identical keys — the DB unique index
  // turns that into "no new notification".
  assert.deepEqual(buildCircularAlerts(items), alerts);
});

test('dhakaParts reports the user-facing calendar day', () => {
  const parts = dhakaParts(at('2026-12-19T18:30:00Z')); // 2026-12-20 00:30 Dhaka
  assert.equal(parts.ymd, '2026-12-20');
});
