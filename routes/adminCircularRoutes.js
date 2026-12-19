'use strict';

/**
 * Admin API for the circular lifecycle (expiry monitoring + alerts).
 *
 * Read paths are pure computation over `job_circulars` (nothing to migrate).
 * Write paths only touch the circular the administrator picked, and degrade
 * gracefully when the lifecycle migration has not been applied yet:
 *   - `closed_at` / `archived_at` are omitted if those columns are missing
 *     (a plain `is_active = false` still means "closed")
 *   - alerts fall back to derived, read-only notifications
 */

const express = require('express');
const { badRequest, notFound, unavailable, unauthorized } = require('../lib/errors');
const { logAdminActivity } = require('../lib/audit');
const {
  classifyCircular,
  summariseCirculars,
  buildCircularAlerts,
  parseCircularDate
} = require('../lib/circularLifecycle');
const alertStore = require('../lib/circularAlerts');

const EDITABLE_FIELDS = [
  'title',
  'title_en',
  'org',
  'org_en',
  'start_date',
  'start_en',
  'end_date',
  'end_en',
  'deadline',
  'deadline_en'
];

const DATE_FIELDS = new Set(['start_date', 'start_en', 'end_date', 'end_en', 'deadline', 'deadline_en']);
const LIFECYCLE_COLUMNS = ['closed_at', 'archived_at'];

function isMissingColumn(error) {
  if (!error) return false;
  if (error.code === '42703') return true;
  return /column .* does not exist/i.test(error.message || '');
}

/** Display string in the same shape the panel writes: "20 Dec 2026". */
function formatEnglishDate(parsed) {
  if (!parsed) return '';
  const noonUtc = new Date(Date.UTC(parsed.y, parsed.m - 1, parsed.d, 12));
  return noonUtc.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC'
  });
}

function createAdminCircularRoutes({ client, auth, logger }) {
  const router = express.Router();

  router.use('/api/admin/circulars', auth.requireAdmin);
  router.use('/api/admin/circulars', (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });

  async function loadRows() {
    if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');
    const { data, error } = await client.from('job_circulars').select('*').order('id', { ascending: false });
    if (error) throw new Error(error.message);
    return data || [];
  }

  function decorate(rows, nowMs = Date.now()) {
    return rows.map((row) => classifyCircular(row, nowMs));
  }

  async function writeCircular(id, patch) {
    const { data, error } = await client
      .from('job_circulars')
      .update(patch)
      .eq('id', id)
      .select('*')
      .maybeSingle();

    if (error && isMissingColumn(error)) {
      const fallback = { ...patch };
      for (const column of LIFECYCLE_COLUMNS) delete fallback[column];
      const retry = await client.from('job_circulars').update(fallback).eq('id', id).select('*').maybeSingle();
      if (retry.error) throw new Error(retry.error.message);
      if (!retry.data) throw notFound('Circular not found.', 'not_found');
      return { row: retry.data, degraded: true };
    }

    if (error) throw new Error(error.message);
    if (!data) throw notFound('Circular not found.', 'not_found');
    return { row: data, degraded: false };
  }

  function parseId(req) {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) throw badRequest('Valid circular id is required.', 'invalid_circular_id');
    return id;
  }

  async function audit(req, action, entityId, details) {
    await logAdminActivity(
      client,
      {
        adminUser: req.user?.email || req.user?.id || 'unknown',
        action,
        entityType: 'job_circular',
        entityId: String(entityId || ''),
        details: details || {}
      },
      logger
    );
  }

  function derivedAlerts(items) {
    const titles = new Map(items.map((item) => [item.id, item.title]));
    const createdAt = new Date().toISOString();
    return buildCircularAlerts(items).map((alert) => ({
      id: `derived:${alert.kind}:${alert.circularId}:${alert.dueKey}`,
      circularId: alert.circularId,
      kind: alert.kind,
      dueKey: alert.dueKey,
      title: titles.get(alert.circularId) || '',
      seenAt: null,
      createdAt,
      derived: true
    }));
  }

  // ---------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------

  router.get('/api/admin/circulars', async (req, res) => {
    const items = decorate(await loadRows());
    const status = String(req.query.status || 'all').trim();
    const filtered = status && status !== 'all' ? items.filter((item) => item.status === status) : items;

    res.json({
      timezone: 'Asia/Dhaka',
      generatedAt: new Date().toISOString(),
      summary: summariseCirculars(items),
      items: filtered
    });
  });

  router.get('/api/admin/circulars/summary', async (req, res) => {
    const items = decorate(await loadRows());
    res.json({ timezone: 'Asia/Dhaka', generatedAt: new Date().toISOString(), summary: summariseCirculars(items) });
  });

  router.get('/api/admin/circulars/alerts', async (req, res) => {
    const items = decorate(await loadRows());
    const derived = derivedAlerts(items);
    const sync = await alertStore.syncCircularAlerts(client, buildCircularAlerts(items), { logger });
    const listed = await alertStore.listCircularAlerts(client, { limit: 50 });

    if (listed.storage === 'database') {
      const unread = await alertStore.countUnreadAlerts(client);
      const titles = new Map(items.map((item) => [item.id, item.title]));
      return res.json({
        storage: 'database',
        timezone: 'Asia/Dhaka',
        generatedAt: new Date().toISOString(),
        createdByScan: sync.inserted || 0,
        unread: unread.unread || 0,
        alerts: listed.alerts.map((alert) => ({ ...alert, title: titles.get(alert.circularId) || '', derived: false }))
      });
    }

    // Migration not applied yet: derived, read-only notifications.
    return res.json({
      storage: listed.storage === 'migration_pending' || sync.storage === 'migration_pending' ? 'migration_pending' : 'unavailable',
      timezone: 'Asia/Dhaka',
      generatedAt: new Date().toISOString(),
      createdByScan: 0,
      unread: derived.length,
      alerts: derived,
      hint: 'supabase/migrations/20261219000001_circular_lifecycle_alerts.sql চালালে নোটিফিকেশন স্থায়ীভাবে সংরক্ষিত হবে (একই পোস্ট বারবার দেখাবে না)।'
    });
  });

  router.post('/api/admin/circulars/alerts/seen', async (req, res) => {
    const body = req.body || {};
    const result = await alertStore.markCircularAlertsSeen(client, {
      ids: Array.isArray(body.ids) ? body.ids : [],
      all: body.all === true
    });
    res.json({ ok: true, ...result });
  });

  /** Manual "scan now" — also runs automatically on every dashboard load. */
  router.post('/api/admin/circulars/scan', async (req, res) => {
    const items = decorate(await loadRows());
    const alerts = buildCircularAlerts(items);
    const result = await alertStore.syncCircularAlerts(client, alerts, { logger });
    await audit(req, 'circular_scan', '', { detected: alerts.length, stored: result.inserted || 0 });
    res.json({
      ok: true,
      storage: result.storage,
      detected: alerts.length,
      created: result.inserted || 0,
      summary: summariseCirculars(items),
      generatedAt: new Date().toISOString()
    });
  });

  // ---------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------

  router.post('/api/admin/circulars/:id/close', async (req, res) => {
    const id = parseId(req);
    const nowIso = new Date().toISOString();
    const { row, degraded } = await writeCircular(id, { is_active: false, closed_at: nowIso });
    await audit(req, 'circular_close', id, { degraded });
    res.json({ ok: true, degraded, item: classifyCircular(row) });
  });

  router.post('/api/admin/circulars/:id/reopen', async (req, res) => {
    const id = parseId(req);
    const { row, degraded } = await writeCircular(id, { is_active: true, closed_at: null, archived_at: null });
    await audit(req, 'circular_reopen', id, { degraded });
    res.json({ ok: true, degraded, item: classifyCircular(row) });
  });

  router.post('/api/admin/circulars/:id/archive', async (req, res) => {
    const id = parseId(req);
    const nowIso = new Date().toISOString();
    // Soft delete: the row stays in the database, the site and alerts ignore it.
    const { row, degraded } = await writeCircular(id, { is_active: false, archived_at: nowIso });
    await audit(req, 'circular_archive', id, { degraded });
    res.json({ ok: true, softDeleted: true, degraded, item: classifyCircular(row) });
  });

  router.post('/api/admin/circulars/:id/restore', async (req, res) => {
    const id = parseId(req);
    const { row, degraded } = await writeCircular(id, { is_active: true, archived_at: null, closed_at: null });
    await audit(req, 'circular_restore', id, { degraded });
    res.json({ ok: true, degraded, item: classifyCircular(row) });
  });

  router.post('/api/admin/circulars/:id/extend', async (req, res) => {
    const id = parseId(req);
    const body = req.body || {};
    const rawEnd = String(body.endDate || body.end_date || '').trim();
    if (!rawEnd) throw badRequest('নতুন শেষ তারিখ দিন (যেমন ২০ ডিসেম্বর ২০২৬ বা 2026-12-20)।', 'end_date_required');

    const parsed = parseCircularDate(rawEnd);
    if (!parsed) {
      throw badRequest(
        `"${rawEnd}" তারিখটি বোঝা যায়নি। 20 Dec 2026, ২০ ডিসেম্বর ২০২৬ বা 2026-12-20 এভাবে দিন।`,
        'invalid_end_date'
      );
    }

    const enText = String(body.endDateEn || body.end_en || '').trim() || formatEnglishDate(parsed);
    const patch = {
      end_date: rawEnd,
      end_en: enText,
      deadline: rawEnd,
      deadline_en: enText,
      is_active: true,
      closed_at: null,
      archived_at: null
    };

    const { row, degraded } = await writeCircular(id, patch);
    await audit(req, 'circular_extend', id, { endYmd: parsed.ymd, degraded });

    res.json({
      ok: true,
      degraded,
      extendedTo: parsed.ymd,
      item: classifyCircular(row)
    });
  });

  router.patch('/api/admin/circulars/:id', async (req, res) => {
    const id = parseId(req);
    const body = req.body || {};
    const patch = {};

    for (const field of EDITABLE_FIELDS) {
      if (body[field] === undefined) continue;
      const value = String(body[field] ?? '').trim();
      if (DATE_FIELDS.has(field) && value && !parseCircularDate(value)) {
        throw badRequest(`"${field}" এর তারিখটি বোঝা যায়নি: ${value}`, 'invalid_date');
      }
      patch[field] = value.slice(0, 400);
    }

    if (Object.keys(patch).length === 0) throw badRequest('Nothing to update.', 'empty_patch');

    // Keep the duplicate display columns the panel relies on in sync.
    if (patch.end_date !== undefined && patch.end_en === undefined) patch.end_en = patch.end_date;
    if (patch.end_date !== undefined) patch.deadline = patch.end_date;
    if (patch.deadline_en === undefined && patch.end_en !== undefined) patch.deadline_en = patch.end_en;

    const { row, degraded } = await writeCircular(id, patch);
    await audit(req, 'circular_edit', id, { fields: Object.keys(patch), degraded });

    res.json({ ok: true, degraded, item: classifyCircular(row) });
  });

  return router;
}

/**
 * Daily scan endpoint for Vercel Cron (see vercel.json).
 * Protected by CRON_SECRET when that variable is set; otherwise an admin
 * session is required, so the route is never public.
 */
function createCircularCronRoutes({ client, auth, logger }) {
  const router = express.Router();
  const cronSecret = String(process.env.CRON_SECRET || '').trim();

  const handler = async (req, res) => {
    if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');
    const { data, error } = await client.from('job_circulars').select('*').order('id', { ascending: false });
    if (error) throw new Error(error.message);

    const items = (data || []).map((row) => classifyCircular(row));
    const alerts = buildCircularAlerts(items);
    const result = await alertStore.syncCircularAlerts(client, alerts, { logger });

    logger?.info?.('[cron] circular lifecycle scan', {
      detected: alerts.length,
      created: result.inserted || 0,
      storage: result.storage
    });

    res.json({
      ok: true,
      storage: result.storage,
      detected: alerts.length,
      created: result.inserted || 0,
      summary: summariseCirculars(items),
      generatedAt: new Date().toISOString()
    });
  };

  const guard = cronSecret
    ? (req, res, next) => {
        const header = String(req.headers.authorization || '');
        if (header !== `Bearer ${cronSecret}`) {
          return next(unauthorized('Invalid cron secret.', 'invalid_cron_secret'));
        }
        return next();
      }
    : auth.requireAdmin;

  router.get('/api/cron/circular-lifecycle', guard, handler);
  router.post('/api/cron/circular-lifecycle', guard, handler);

  return router;
}

module.exports = { createAdminCircularRoutes, createCircularCronRoutes };
