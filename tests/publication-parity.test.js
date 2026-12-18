'use strict';

/**
 * Publication parity with the admin panel.
 *
 * The admin panel shows a circular/service unless `is_active` is explicitly
 * false. The public listings used `.eq('is_active', true)`, which hid every row
 * whose flag was never written (NULL) — the row was visible in the panel but
 * missing from the site. These tests pin the two apps to the same rule and make
 * sure an explicitly hidden row still stays hidden.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../app');
const { loadConfig } = require('../lib/config');
const { createFakeSupabase } = require('./helpers/fakeSupabase');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger;
  }
};

function makeConfig(overrides = {}) {
  return loadConfig({
    NODE_ENV: 'test',
    SUPABASE_URL: 'https://test-project.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    CREDENTIAL_ENCRYPTION_KEY: 'c'.repeat(64),
    ADMIN_EMAILS: 'admin@example.com',
    RATE_LIMIT_ENABLED: 'false',
    ...overrides
  });
}

/** Rows shaped the way the admin panel writes them (blank optional columns). */
function panelTables() {
  return {
    job_circulars: [
      // published (panel: isActive true)
      {
        id: 1,
        title: 'অফিস সহকারী',
        title_en: 'Office Assistant',
        ministry: 'জনপ্রশাসন মন্ত্রণালয়',
        ministry_en: 'Ministry of Public Administration',
        category: 'admin',
        fee: 99,
        is_active: true
      },
      // never toggled: the panel writes no flag / NULL — still published there
      {
        id: 2,
        title: 'শিক্ষক নিয়োগ',
        title_en: 'Teacher Recruitment',
        ministry: 'শিক্ষা মন্ত্রণালয়',
        ministry_en: 'Ministry of Education',
        category: 'admin',
        fee: 0,
        is_active: null
      },
      // explicitly hidden with the panel's Hide button
      {
        id: 3,
        title: 'লুকানো বিজ্ঞপ্তি',
        title_en: 'Hidden Circular',
        ministry: 'X',
        ministry_en: 'X',
        category: 'admin',
        fee: 99,
        is_active: false
      },
      // column entirely absent from the row payload
      {
        id: 4,
        title: 'ফলাফল প্রকাশ',
        title_en: 'Result Published',
        ministry: 'বাংলাদেশ ব্যাংক',
        ministry_en: 'Bangladesh Bank',
        category: 'admin',
        fee: 99
      }
    ],
    service_packages: [
      { id: 10, title: 'সার্ভিস', title_en: 'Service', tier: 'Basic', price: 499, is_active: true },
      { id: 11, title: 'নতুন কার্ড', title_en: 'New Card', tier: 'Plus', price: 699 },
      { id: 12, title: 'বন্ধ', title_en: 'Retired', tier: 'Old', price: 199, is_active: false }
    ]
  };
}

async function boot(tables) {
  const client = createFakeSupabase({ tables });
  const config = makeConfig();
  const app = createApp({ config, client, logger: silentLogger });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    get: async (path) => {
      const res = await fetch(`${baseUrl}${path}`);
      return { status: res.status, body: await res.json() };
    },
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test('parity: circulars visible in the admin panel are visible on the site', async (t) => {
  const app = await boot(panelTables());
  t.after(() => app.close());

  const { status, body } = await app.get('/api/jobs');
  assert.equal(status, 200);
  const ids = body.jobs.map((job) => job.id).sort((a, b) => a - b);

  assert.deepEqual(ids, [1, 2, 4], 'published, NULL-flag and missing-flag rows are listed; the hidden one is not');
  assert.ok(
    !body.jobs.some((job) => job.id === 3),
    'a circular hidden from the panel must stay hidden on the site'
  );
});

test('parity: services follow the same is_active rule', async (t) => {
  const app = await boot(panelTables());
  t.after(() => app.close());

  const { body } = await app.get('/api/services');
  const ids = body.services.map((service) => service.id).sort((a, b) => a - b);
  assert.deepEqual(ids, [10, 11], 'a service with no flag is published, an explicitly retired one is not');
});

test('parity: panel-shaped circulars still render as usable frontend objects', async (t) => {
  const app = await boot(panelTables());
  t.after(() => app.close());

  const { body } = await app.get('/api/jobs');
  const job = body.jobs.find((row) => row.id === 2);

  // The panel writes category 'admin' and leaves salary/description blank; the
  // card must still have a title, an organisation and a numeric fee.
  assert.equal(job.jobDesignation, 'শিক্ষক নিয়োগ');
  assert.equal(job.ministryCompanyName, 'শিক্ষা মন্ত্রণালয়');
  assert.equal(job.category, 'admin');
  assert.equal(typeof job.fee, 'number');
  assert.ok(job.fee > 0, 'a zero fee falls back to the default charge instead of rendering ৳0');
});
