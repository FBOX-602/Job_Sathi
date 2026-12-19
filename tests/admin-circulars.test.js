'use strict';

/**
 * Admin circular API: status computation, actions and the "migration not yet
 * applied" fallback. Uses a tiny in-memory fake of the Supabase query builder —
 * no network, no database.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createAdminCircularRoutes } = require('../routes/adminCircularRoutes');

const ROWS = [
  {
    id: 11,
    title: 'সড়ক ও জনপথ অধিদপ্তর',
    title_en: 'Roads and Highways',
    org: 'সড়ক ও জনপথ',
    org_en: 'RHD',
    start_date: '১ ডিসেম্বর ২০২৬',
    start_en: '01 Dec 2026',
    end_date: '২০ ডিসেম্বর ২০২৬',
    end_en: '20 Dec 2026',
    deadline: '২০ ডিসেম্বর ২০২৬',
    deadline_en: '20 Dec 2026',
    is_active: true
  },
  {
    id: 12,
    title: 'শিক্ষা অধিদপ্তর',
    title_en: 'Directorate of Education',
    org: 'শিক্ষা অধিদপ্তর',
    org_en: 'DOE',
    start_date: '2026-11-01',
    start_en: '2026-11-01',
    end_date: '2026-12-01',
    end_en: '2026-12-01',
    deadline: '2026-12-01',
    deadline_en: '2026-12-01',
    is_active: true
  }
];

function createFakeClient({ alertsTable = false } = {}) {
  const rows = ROWS.map((row) => ({ ...row }));
  const writes = [];

  function builder(table) {
    const ctx = { table, filters: [], patch: null, mode: 'select' };

    const api = {
      select() {
        return api;
      },
      order() {
        return api;
      },
      limit() {
        return api;
      },
      is() {
        return api;
      },
      in() {
        return api;
      },
      eq(column, value) {
        ctx.filters.push([column, value]);
        return api;
      },
      update(patch) {
        ctx.mode = 'update';
        ctx.patch = patch;
        return api;
      },
      upsert(payload) {
        ctx.mode = 'upsert';
        ctx.payload = payload;
        return api;
      },
      single() {
        return api.maybeSingle();
      },
      maybeSingle() {
        return Promise.resolve(buildResult());
      },
      then(onFulfilled, onRejected) {
        return Promise.resolve(buildResult()).then(onFulfilled, onRejected);
      }
    };

    function buildResult() {
      if (table === 'circular_alerts') {
        if (!alertsTable) {
          return { data: null, error: { code: '42P01', message: 'relation "public.circular_alerts" does not exist' } };
        }
        if (ctx.mode === 'upsert') return { data: (ctx.payload || []).map((_, index) => ({ id: index + 1 })), error: null };
        if (ctx.mode === 'update') return { data: [{ id: 1 }], error: null };
        return { data: [], error: null, count: 0 };
      }

      if (ctx.mode === 'update') {
        writes.push({ table, patch: ctx.patch, filters: ctx.filters });
        const target = rows.find((row) => ctx.filters.every(([column, value]) => String(row[column]) === String(value)));
        if (!target) return { data: null, error: null };
        // Missing lifecycle columns behave like a fresh (unmigrated) database.
        const patch = { ...ctx.patch };
        if (patch.closed_at !== undefined || patch.archived_at !== undefined) {
          return { data: null, error: { code: '42703', message: 'column "closed_at" does not exist' } };
        }
        Object.assign(target, patch);
        return { data: { ...target }, error: null };
      }

      return { data: rows.map((row) => ({ ...row })), error: null };
    }

    return api;
  }

  return {
    writes,
    from(table) {
      return builder(table);
    }
  };
}

function makeApp(client) {
  const app = express();
  app.use(express.json());
  const auth = { requireAdmin: (req, res, next) => { req.user = { email: 'admin@example.com', id: 'u1' }; next(); } };
  app.use(
    createAdminCircularRoutes({
      client,
      auth,
      logger: { info() {}, warn() {}, error() {} }
    })
  );
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: { message: err.message } })); // eslint-disable-line no-unused-vars
  return app;
}

function call(app, { method = 'GET', path = '/', body } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = http.request(
        { host: '127.0.0.1', port, path, method, headers: payload ? { 'Content-Type': 'application/json' } : {} },
        (res) => {
          let text = '';
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null });
          });
        }
      );
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

test('lists circulars with a Dhaka-timezone status and the four summary buckets', async () => {
  const app = makeApp(createFakeClient());

  const res = await call(app, { path: '/api/admin/circulars' });
  assert.equal(res.status, 200);
  assert.equal(res.json.timezone, 'Asia/Dhaka');
  assert.equal(res.json.items.length, 2);

  const summary = res.json.summary;
  assert.equal(summary.total, 2);
  for (const bucket of ['active', 'expiringSoon', 'expired', 'upcoming']) {
    assert.equal(typeof summary[bucket], 'number', `summary.${bucket} must be a number`);
  }

  const rhd = res.json.items.find((item) => item.id === 11);
  // Bangla display text is parsed to a real date.
  assert.equal(rhd.endYmd, '2026-12-20');
  assert.equal(rhd.endDateParsed, true);
  assert.equal(rhd.startYmd, '2026-12-01');
  assert.ok(['active', 'expiring_soon', 'expired'].includes(rhd.status));
});

test('filters by status through the query string', async () => {
  const client = createFakeClient();
  const app = makeApp(client);
  const res = await call(app, { path: '/api/admin/circulars?status=expired' });
  assert.equal(res.status, 200);
  for (const item of res.json.items) assert.equal(item.status, 'expired');
});

test('extend moves the end date, keeps the panel duplicates in sync and reopens the post', async () => {
  const client = createFakeClient();
  const app = makeApp(client);

  const res = await call(app, {
    method: 'POST',
    path: '/api/admin/circulars/12/extend',
    body: { endDate: '২০ জানুয়ারি ২০২৭' }
  });

  assert.equal(res.status, 200);
  assert.equal(res.json.extendedTo, '2027-01-20');
  assert.equal(res.json.item.endYmd, '2027-01-20');

  const write = client.writes.at(-1);
  assert.equal(write.patch.end_date, '২০ জানুয়ারি ২০২৭');
  assert.equal(write.patch.deadline, '২০ জানুয়ারি ২০২৭');
  assert.equal(write.patch.deadline_en, '20 Jan 2027');
  assert.equal(write.patch.is_active, true);
});

test('extend rejects an unreadable date instead of storing garbage', async () => {
  const app = makeApp(createFakeClient());
  const res = await call(app, {
    method: 'POST',
    path: '/api/admin/circulars/12/extend',
    body: { endDate: 'কিছুদিন পর' }
  });
  assert.equal(res.status, 400);
  assert.match(res.json.error.message, /বোঝা যায়নি/);
});

test('close works even before the lifecycle columns exist (is_active fallback)', async () => {
  const client = createFakeClient();
  const app = makeApp(client);

  const res = await call(app, { method: 'POST', path: '/api/admin/circulars/11/close' });
  assert.equal(res.status, 200);
  assert.equal(res.json.degraded, true);
  assert.equal(res.json.item.status, 'closed');

  const writes = client.writes;
  assert.ok(writes.some((write) => write.patch.is_active === false));
  assert.ok(writes.some((write) => write.patch.closed_at === undefined));
});

test('archive is a soft delete: is_active=false, never a row removal', async () => {
  const client = createFakeClient();
  const app = makeApp(client);
  const res = await call(app, { method: 'POST', path: '/api/admin/circulars/11/archive' });
  assert.equal(res.status, 200);
  assert.equal(res.json.softDeleted, true);
  assert.equal(res.json.degraded, true);
  assert.equal(client.writes.at(-1).patch.is_active, false);
});

test('alerts fall back to derived notifications while the migration is pending', async () => {
  const app = makeApp(createFakeClient({ alertsTable: false }));
  const res = await call(app, { path: '/api/admin/circulars/alerts' });
  assert.equal(res.status, 200);
  assert.equal(res.json.storage, 'migration_pending');
  assert.ok(Array.isArray(res.json.alerts));
  assert.ok(res.json.alerts.every((alert) => alert.derived === true));
  assert.ok(res.json.hint);
});

test('alerts read from the table once the migration has been applied', async () => {
  const app = makeApp(createFakeClient({ alertsTable: true }));
  const res = await call(app, { path: '/api/admin/circulars/alerts' });
  assert.equal(res.status, 200);
  assert.equal(res.json.storage, 'database');
  assert.equal(typeof res.json.unread, 'number');
});

test('patch validates dates before writing', async () => {
  const app = makeApp(createFakeClient());
  const bad = await call(app, {
    method: 'PATCH',
    path: '/api/admin/circulars/11',
    body: { end_date: '৩১ ফেব্রুয়ারি ২০২৬' }
  });
  assert.equal(bad.status, 400);

  const ok = await call(app, {
    method: 'PATCH',
    path: '/api/admin/circulars/11',
    body: { end_date: '2027-01-05' }
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.item.endYmd, '2027-01-05');
});
