'use strict';

/**
 * Teletalk circular watcher — isolated admin + cron API.
 *
 *   GET  /api/admin/teletalk         (admin)  dashboard payload
 *   POST /api/admin/teletalk/check   (admin)  run a check now (optional seed/dryRun)
 *   GET  /api/cron/teletalk-watch    (cron)   scheduled run, CRON_SECRET guarded
 *
 * Nothing here touches `job_circulars`, the public site, or any existing
 * route: detected circulars are only stored and reported.
 */

const express = require('express');
const { badRequest, unauthorized, unavailable } = require('../lib/errors');
const { logAdminActivity } = require('../lib/audit');
const { createTelegramNotifier } = require('../lib/telegram');
const { runTeletalkWatch, describeRun } = require('../lib/teletalkWatchRunner');
const store = require('../lib/teletalkStore');
const { DEFAULT_LIST_URL, SOURCE_LABEL } = require('../lib/teletalkWatch');

function buildNotifier(logger) {
  return createTelegramNotifier({
    token: process.env.TELEGRAM_BOT_TOKEN,
    chatId: process.env.TELEGRAM_CHAT_ID,
    logger
  });
}

function resolveListUrl() {
  return String(process.env.TELETALK_LIST_URL || DEFAULT_LIST_URL).trim() || DEFAULT_LIST_URL;
}

function booleanFlag(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function createTeletalkRoutes({ client, auth, logger }) {
  const router = express.Router();

  router.use('/api/admin/teletalk', auth.requireAdmin);
  router.use('/api/admin/teletalk', (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });

  router.get('/api/admin/teletalk', async (req, res) => {
    if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');

    const [recent, runs] = await Promise.all([store.listRecent(client, { limit: 40 }), store.listRuns(client, { limit: 8 })]);
    const notifier = buildNotifier(logger);

    res.json({
      ok: true,
      source: { label: SOURCE_LABEL, url: resolveListUrl() },
      storage: recent.storage === 'database' ? 'database' : recent.storage,
      telegram: notifier.describe(),
      recent: recent.rows.map((row) => ({
        id: Number(row.external_id),
        orgName: row.org_name || '',
        orgNameBn: row.org_name_bn || '',
        title: row.title || '',
        titleBn: row.title_bn || '',
        vacancy: row.vacancy || '',
        publishedAt: row.published_at,
        deadlineAt: row.deadline_at,
        url: row.url || '',
        firstSeenAt: row.first_seen_at,
        notifiedAt: row.notified_at
      })),
      runs: runs.rows.map((row) => ({
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        status: row.status,
        fetched: row.fetched,
        fresh: row.fresh,
        circulars: row.circulars,
        notified: row.notified,
        detail: row.detail
      }))
    });
  });

  router.post('/api/admin/teletalk/check', async (req, res) => {
    if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const dryRun = booleanFlag(body.dryRun, false);
    const seed = booleanFlag(body.seed, false);
    if (typeof seed !== 'boolean' || typeof dryRun !== 'boolean') {
      throw badRequest('seed and dryRun must be booleans.', 'invalid_flag');
    }

    const summary = await runTeletalkWatch({
      client,
      logger,
      notifier: buildNotifier(logger),
      seed,
      dryRun
    });

    logger?.info?.(describeRun(summary), { actor: req.user?.email || 'admin' });

    if (!dryRun) {
      await logAdminActivity(
        client,
        {
          adminUser: req.user,
          action: 'teletalk_watch_check',
          entityType: 'teletalk_watch',
          entityId: summary.status,
          details: { fetched: summary.fetched, fresh: summary.fresh, notified: summary.notified, seed }
        },
        logger
      );
    }

    res.json({ ok: summary.ok, summary });
  });

  return router;
}

function createTeletalkCronRoutes({ client, logger, auth }) {
  const router = express.Router();
  const cronSecret = String(process.env.CRON_SECRET || '').trim();

  const handler = async (req, res) => {
    if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');
    const summary = await runTeletalkWatch({ client, logger, notifier: buildNotifier(logger) });
    logger?.info?.(describeRun(summary));
    res.status(summary.status === 'fetch_failed' ? 502 : 200).json(summary);
  };

  // Same contract as the lifecycle cron: a Bearer secret when CRON_SECRET is
  // set, otherwise admin-only (so the endpoint is never publicly runnable).
  const guard = cronSecret
    ? (req, res, next) => {
        const header = String(req.headers.authorization || '');
        if (header !== `Bearer ${cronSecret}`) {
          return next(unauthorized('Invalid cron secret.', 'invalid_cron_secret'));
        }
        return next();
      }
    : auth.requireAdmin;

  router.get('/api/cron/teletalk-watch', guard, handler);
  router.post('/api/cron/teletalk-watch', guard, handler);

  return router;
}

module.exports = { createTeletalkRoutes, createTeletalkCronRoutes };
