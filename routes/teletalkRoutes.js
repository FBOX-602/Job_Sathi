'use strict';

/**
 * Teletalk circular watcher — isolated admin + cron API.
 *
 *   GET  /api/admin/teletalk                   (admin) dashboard payload
 *   POST /api/admin/teletalk/check             (admin) run a check now (seed / dryRun)
 *   POST /api/admin/teletalk/settings          (admin) save Telegram token + chat id
 *   POST /api/admin/teletalk/telegram/discover (admin) verify token, list chats that messaged the bot
 *   POST /api/admin/teletalk/telegram/test     (admin) send one test message
 *   GET  /api/admin/teletalk/import/sql        (admin) same rows as a .sql file,
 *                                              for pasting into Supabase by hand
 *   POST /api/admin/teletalk/import            (admin) copy every Teletalk post
 *                                              into job_circulars (the only
 *                                              write path, always manual)
 *   GET  /api/cron/teletalk-watch              (cron)  scheduled run, CRON_SECRET guarded
 *
 * Nothing here touches `job_circulars`, the public site, or any existing
 * route: detected circulars are only stored and reported.
 */

const express = require('express');
const { badRequest, unauthorized, unavailable } = require('../lib/errors');
const { logAdminActivity } = require('../lib/audit');
const {
  createTelegramNotifier,
  normaliseBotToken,
  normaliseChatId,
  getBotIdentity,
  listRecentChats,
  sendTestMessage,
  maskToken,
  maskChatId
} = require('../lib/telegram');
const { runTeletalkWatch, describeRun } = require('../lib/teletalkWatchRunner');
const store = require('../lib/teletalkStore');
const { importTeletalkJobs, countPublicCards } = require('../lib/teletalkImportRunner');
const { buildImportSqlFromJobs } = require('../lib/teletalkSqlExport');
const { extractJobs } = require('../lib/teletalkWatch');
const { fetchListingWithRetry } = require('../lib/teletalkWatchRunner');
const { DEFAULT_LIST_URL, SOURCE_LABEL, dhakaDayKey } = require('../lib/teletalkWatch');

function resolveListUrl() {
  return String(process.env.TELETALK_LIST_URL || DEFAULT_LIST_URL).trim() || DEFAULT_LIST_URL;
}

function booleanFlag(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

/**
 * Token resolution order: whatever the admin saved in the dashboard wins,
 * then the Vercel env vars. The dashboard path exists so a wrong/rotated
 * token can be replaced without a redeploy.
 */
async function resolveTelegramConfig(client, logger) {
  let stored = { storage: 'unavailable', settings: null };
  if (client) {
    try {
      stored = await store.readSettings(client);
    } catch (error) {
      logger?.warn?.('[teletalk] settings read failed', { reason: error?.message });
    }
  }

  const savedToken = String(stored.settings?.botToken || '').trim();
  const savedChat = String(stored.settings?.chatId || '').trim();
  const envToken = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const envChat = String(process.env.TELEGRAM_CHAT_ID || '').trim();

  if (savedToken && savedChat) {
    return {
      botToken: savedToken,
      chatId: savedChat,
      source: 'dashboard',
      storage: stored.storage,
      dailyHeartbeat: stored.settings?.dailyHeartbeat !== false,
      lastHeartbeatAt: stored.settings?.lastHeartbeatAt || null,
      updatedAt: stored.settings?.updatedAt || null,
      updatedBy: stored.settings?.updatedBy || ''
    };
  }

  const useEnv = Boolean(envToken && envChat);
  return {
    botToken: useEnv ? envToken : savedToken || envToken,
    chatId: useEnv ? envChat : savedChat || envChat,
    source: useEnv ? 'env' : savedToken || savedChat ? 'partial' : 'none',
    storage: stored.storage,
    dailyHeartbeat: stored.settings?.dailyHeartbeat !== false,
    lastHeartbeatAt: stored.settings?.lastHeartbeatAt || null,
    updatedAt: stored.settings?.updatedAt || null,
    updatedBy: stored.settings?.updatedBy || ''
  };
}

function buildNotifier(logger, config) {
  return createTelegramNotifier({
    token: config?.botToken,
    chatId: config?.chatId,
    logger,
    source: config?.source || 'env'
  });
}

function buildHeartbeat(config) {
  return {
    enabled: config?.dailyHeartbeat !== false,
    lastDate: config?.lastHeartbeatAt ? dhakaDayKey(config.lastHeartbeatAt) : null
  };
}

/** One short ping per Dhaka day at most, so quiet days still prove liveness. */
async function rememberHeartbeat(client, summary, logger) {
  if (!summary?.heartbeatSent || !client) return;
  try {
    await store.touchHeartbeat(client, new Date().toISOString());
  } catch (error) {
    logger?.warn?.('[teletalk] heartbeat marker failed', { reason: error?.message });
  }
}

function createTeletalkRoutes({ client, auth, logger, fetchImpl }) {
  const router = express.Router();

  router.use('/api/admin/teletalk', auth.requireAdmin);
  router.use('/api/admin/teletalk', (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });

  router.get('/api/admin/teletalk', async (req, res) => {
    if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');

    const [recent, runs, publicCards] = await Promise.all([
      store.listRecent(client, { limit: 40 }),
      store.listRuns(client, { limit: 8 }),
      countPublicCards(client)
    ]);
    const config = await resolveTelegramConfig(client, logger);
    const notifier = buildNotifier(logger, config);

    res.json({
      ok: true,
      source: { label: SOURCE_LABEL, url: resolveListUrl() },
      storage: recent.storage === 'database' ? 'database' : recent.storage,
      publicCards,
      settingsStorage: config.storage,
      telegram: {
        ...notifier.describe(),
        source: config.source,
        updatedAt: config.updatedAt,
        updatedBy: config.updatedBy,
        hasToken: Boolean(config.botToken),
        hasChat: Boolean(config.chatId),
        dailyHeartbeat: config.dailyHeartbeat !== false,
        lastHeartbeatAt: config.lastHeartbeatAt
      },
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

    const config = await resolveTelegramConfig(client, logger);
    const summary = await runTeletalkWatch({
      client,
      logger,
      notifier: buildNotifier(logger, config),
      seed,
      dryRun,
      heartbeat: buildHeartbeat(config),
      fetchImpl
    });

    await rememberHeartbeat(client, summary, logger);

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

  // --- Fallback: the same rows as a ready-to-run SQL file ---------------------
  // Used when the server cannot write to job_circulars (no service role, schema
  // not migrated yet, or the admin simply prefers the Supabase SQL editor).
  router.get('/api/admin/teletalk/import/sql', async (req, res) => {
    const fee = Number.isFinite(Number(req.query.fee)) ? Math.max(0, Math.trunc(Number(req.query.fee))) : undefined;

    let payload;
    try {
      payload = await fetchListingWithRetry({ fetchImpl, listUrl: resolveListUrl(), logger });
    } catch (error) {
      throw unavailable(
        `Teletalk তালিকা আনা যায়নি: ${error.message}`,
        'teletalk_fetch_failed'
      );
    }

    const jobs = extractJobs(payload);
    if (!jobs.length) throw unavailable('Teletalk তালিকা খালি এসেছে — কিছুক্ষণ পরে আবার চেষ্টা করুন।', 'teletalk_empty');

    const { sql, rows } = buildImportSqlFromJobs(jobs, { fee, batchLabel: `${jobs.length} posts` });
    const stamp = new Date().toISOString().slice(0, 10);

    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="teletalk-import-${stamp}.sql"`);
    res.send(`-- ${rows} cards
${sql}`);
  });

  // --- Public import: the admin's explicit one-click copy of every post -------
  router.post('/api/admin/teletalk/import', async (req, res) => {
    if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const dryRun = booleanFlag(body.dryRun, false);
    const fee = Number.isFinite(Number(body.fee)) ? Math.max(0, Math.trunc(Number(body.fee))) : undefined;

    const summary = await importTeletalkJobs({ client, logger, dryRun, fetchImpl, fee });

    if (!dryRun && summary.inserted) {
      await logAdminActivity(
        client,
        {
          adminUser: req.user,
          action: 'teletalk_public_import',
          entityType: 'job_circulars',
          entityId: String(summary.inserted),
          details: { total: summary.total, inserted: summary.inserted, existing: summary.existing, fee: summary.fee }
        },
        logger
      );
    }

    const statusCode = summary.ok ? 200 : summary.status === 'migration_pending' ? 400 : 502;
    res.status(statusCode).json({ ok: summary.ok, summary });
  });

  // --- Telegram setup written from the dashboard (no Vercel env / redeploy) --
  router.post('/api/admin/teletalk/settings', async (req, res) => {
    if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    const existing = await resolveTelegramConfig(client, logger);
    const rawToken = body.botToken === undefined || body.botToken === null ? existing.botToken : body.botToken;
    const rawChat = body.chatId === undefined || body.chatId === null ? existing.chatId : body.chatId;

    const token = normaliseBotToken(rawToken);
    if (body.botToken !== undefined && !token.ok) throw badRequest(token.reason, 'invalid_bot_token');

    const chat = normaliseChatId(rawChat);
    if (body.chatId !== undefined && !chat.ok) throw badRequest(chat.reason, 'invalid_chat_id');

    if (!token.ok || !chat.ok) {
      throw badRequest('টোকেন আর চ্যাট আইডি দুটোই দরকার।', 'telegram_incomplete');
    }

    const dailyHeartbeat = typeof body.dailyHeartbeat === 'boolean' ? body.dailyHeartbeat : undefined;

    const saved = await store.saveSettings(client, {
      botToken: token.token,
      chatId: chat.chatId,
      dailyHeartbeat,
      updatedBy: req.user?.email || 'admin'
    });

    if (!saved.ok) {
      throw badRequest(
        saved.storage === 'migration_pending'
          ? 'সেটিংস টেবিল নেই — docs/supabase-setup-all.sql চালান।'
          : 'সেটিংস সেভ করা যায়নি।',
        saved.storage === 'migration_pending' ? 'migration_pending' : 'settings_save_failed'
      );
    }

    await logAdminActivity(
      client,
      {
        adminUser: req.user,
        action: 'teletalk_watch_settings',
        entityType: 'teletalk_watch',
        entityId: 'telegram',
        details: { chatId: maskChatId(chat.chatId), token: maskToken(token.token), dailyHeartbeat }
      },
      logger
    );

    res.json({
      ok: true,
      telegram: {
        enabled: true,
        source: 'dashboard',
        chatId: maskChatId(chat.chatId),
        token: maskToken(token.token),
        dailyHeartbeat: dailyHeartbeat === undefined ? true : dailyHeartbeat
      }
    });
  });

  router.post('/api/admin/teletalk/telegram/discover', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const existing = client ? await resolveTelegramConfig(client, logger) : { botToken: '' };
    const token = normaliseBotToken(body.botToken === undefined ? existing.botToken : body.botToken);
    if (!token.ok) throw badRequest(token.reason, 'invalid_bot_token');

    const identity = await getBotIdentity({ token: token.token, fetchImpl });
    if (!identity.ok) {
      return res.status(400).json({ ok: false, error: identity.reason, hint: identity.hint, code: 'telegram_token_invalid' });
    }

    const chats = await listRecentChats({ token: token.token, fetchImpl });
    return res.json({
      ok: true,
      bot: identity.bot,
      chats: chats.chats || [],
      empty: Boolean(chats.empty),
      hint: chats.empty
        ? 'বটকে এখনো কোনো মেসেজ যায়নি — Telegram-এ বটটা খুলে Start চেপে একটা মেসেজ পাঠান, তারপর আবার “চ্যাট খুঁজুন” চাপুন।'
        : null
    });
  });

  router.post('/api/admin/teletalk/telegram/test', async (req, res) => {
    if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    let botToken = String(body.botToken || '').trim();
    let chatId = String(body.chatId || '').trim();
    if (!botToken || !chatId) {
      const config = await resolveTelegramConfig(client, logger);
      botToken = botToken || config.botToken;
      chatId = chatId || config.chatId;
    }

    const token = normaliseBotToken(botToken);
    if (!token.ok) throw badRequest(token.reason, 'invalid_bot_token');
    const chat = normaliseChatId(chatId);
    if (!chat.ok) throw badRequest('আগে চ্যাট আইডি সেভ করুন, তারপর টেস্ট করুন।', 'invalid_chat_id');

    const result = await sendTestMessage({ token: token.token, chatId: chat.chatId, fetchImpl });
    return res.status(result.ok ? 200 : 400).json({
      ok: result.ok,
      error: result.ok ? null : result.reason,
      hint: result.hint || null
    });
  });

  return router;
}

function createTeletalkCronRoutes({ client, logger, auth }) {
  const router = express.Router();
  const cronSecret = String(process.env.CRON_SECRET || '').trim();

  const handler = async (req, res) => {
    if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');
    const config = await resolveTelegramConfig(client, logger);
    const summary = await runTeletalkWatch({
      client,
      logger,
      notifier: buildNotifier(logger, config),
      heartbeat: buildHeartbeat(config)
    });
    await rememberHeartbeat(client, summary, logger);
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

module.exports = { createTeletalkRoutes, createTeletalkCronRoutes, resolveTelegramConfig };
