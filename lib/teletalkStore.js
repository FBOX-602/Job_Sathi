'use strict';

/**
 * Storage for the Teletalk watcher.
 *
 * Three additive tables (see supabase/migrations/20261222000001_teletalk_job_watch.sql):
 *   teletalk_seen_jobs     — one row per Teletalk post id already reported
 *   teletalk_watch_runs    — one row per check run (audit trail for the dashboard)
 *   teletalk_watch_settings— single row: Telegram token + chat id typed in the
 *                            dashboard (so setup needs no Vercel env + redeploy)
 *
 * Everything here tolerates the migration not having been applied yet: the
 * caller gets `storage: 'migration_pending'` instead of an exception, so the
 * dashboard keeps loading and the cron job stays green.
 */

const SEEN_TABLE = 'teletalk_seen_jobs';
const RUNS_TABLE = 'teletalk_watch_runs';
const SETTINGS_TABLE = 'teletalk_watch_settings';
const PAGE_SIZE = 1000;

function isMissingTableError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  if (code === '42P01' || code === 'PGRST205' || code === 'PGRST204') return true;
  const message = String(error.message || '');
  return (
    /relation .* does not exist/i.test(message) ||
    /could not find the table/i.test(message) ||
    /schema cache/i.test(message)
  );
}

function toRow(job, { notifiedAt = null, channel = null } = {}) {
  return {
    external_id: job.externalId,
    org_id: job.orgId || null,
    org_name: job.orgName || '',
    org_name_bn: job.orgNameBn || '',
    title: job.title || '',
    title_bn: job.titleBn || '',
    vacancy: job.vacancy || '',
    published_at: job.publishedAt,
    deadline_at: job.deadlineAt,
    url: job.url || '',
    notified_at: notifiedAt,
    notified_channel: channel
  };
}

/** Every Teletalk id we have already recorded (paginated; grows slowly). */
async function listSeenIds(client) {
  if (!client) return { storage: 'unavailable', ids: new Set() };

  const ids = new Set();
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await client
      .from(SEEN_TABLE)
      .select('external_id')
      .order('external_id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      if (isMissingTableError(error)) return { storage: 'migration_pending', ids };
      throw new Error(error.message);
    }

    const rows = data || [];
    for (const row of rows) {
      const id = Number(row.external_id);
      if (Number.isInteger(id)) ids.add(id);
    }
    if (rows.length < PAGE_SIZE) break;
  }

  return { storage: 'database', ids };
}

async function saveSeen(client, jobs, { notifiedAt = null, channel = null } = {}) {
  if (!client || !jobs.length) return { inserted: 0, storage: 'skipped' };

  const rows = jobs.map((job) => toRow(job, { notifiedAt, channel }));
  const { error } = await client.from(SEEN_TABLE).upsert(rows, {
    onConflict: 'external_id',
    ignoreDuplicates: true
  });

  if (error) {
    if (isMissingTableError(error)) return { inserted: 0, storage: 'migration_pending' };
    throw new Error(error.message);
  }
  return { inserted: rows.length, storage: 'database' };
}

async function markNotified(client, externalIds, { channel = 'telegram' } = {}) {
  if (!client || !externalIds.length) return 0;
  const { error } = await client
    .from(SEEN_TABLE)
    .update({ notified_at: new Date().toISOString(), notified_channel: channel })
    .in('external_id', externalIds);
  if (error) {
    if (isMissingTableError(error)) return 0;
    throw new Error(error.message);
  }
  return externalIds.length;
}

async function listRecent(client, { limit = 40 } = {}) {
  if (!client) return { storage: 'unavailable', rows: [] };
  const { data, error } = await client
    .from(SEEN_TABLE)
    .select('*')
    .order('first_seen_at', { ascending: false })
    .limit(limit);

  if (error) {
    if (isMissingTableError(error)) return { storage: 'migration_pending', rows: [] };
    throw new Error(error.message);
  }
  return { storage: 'database', rows: data || [] };
}

async function recordRun(client, run) {
  if (!client) return false;
  const row = {
    started_at: run.startedAt,
    finished_at: run.finishedAt,
    status: run.status,
    fetched: run.fetched || 0,
    fresh: run.fresh || 0,
    circulars: run.circulars || 0,
    notified: run.notified || 0,
    detail: run.detail ? String(run.detail).slice(0, 500) : null
  };
  try {
    const { error } = await client.from(RUNS_TABLE).insert(row);
    if (error) return false;
    return true;
  } catch {
    return false;
  }
}

async function listRuns(client, { limit = 10 } = {}) {
  if (!client) return { storage: 'unavailable', rows: [] };
  const { data, error } = await client
    .from(RUNS_TABLE)
    .select('*')
    .order('started_at', { ascending: false })
    .limit(limit);

  if (error) {
    if (isMissingTableError(error)) return { storage: 'migration_pending', rows: [] };
    throw new Error(error.message);
  }
  return { storage: 'database', rows: data || [] };
}


/* ------------------------------------------------------- Telegram settings */

/**
 * The dashboard can store the bot token + chat id, which removes the Vercel
 * env-var + redeploy step from setup. One row only (`id = 1`).
 */
async function readSettings(client) {
  const empty = { storage: 'unavailable', settings: null };
  if (!client) return empty;

  const { data, error } = await client
    .from(SETTINGS_TABLE)
    .select('telegram_bot_token, telegram_chat_id, daily_heartbeat, last_heartbeat_at, updated_at, updated_by')
    .eq('id', 1)
    .maybeSingle();

  if (error) {
    if (isMissingTableError(error)) return { storage: 'migration_pending', settings: null };
    throw new Error(error.message);
  }
  if (!data) return { storage: 'database', settings: null };
  return {
    storage: 'database',
    settings: {
      botToken: data.telegram_bot_token || '',
      chatId: data.telegram_chat_id || '',
      dailyHeartbeat: data.daily_heartbeat !== false,
      lastHeartbeatAt: data.last_heartbeat_at || null,
      updatedAt: data.updated_at || null,
      updatedBy: data.updated_by || ''
    }
  };
}

async function saveSettings(client, { botToken = '', chatId = '', dailyHeartbeat, updatedBy = '' } = {}) {
  if (!client) return { ok: false, storage: 'unavailable' };
  const row = {
    id: 1,
    telegram_bot_token: String(botToken || ''),
    telegram_chat_id: String(chatId || ''),
    updated_at: new Date().toISOString(),
    updated_by: String(updatedBy || '').slice(0, 200)
  };
  if (typeof dailyHeartbeat === 'boolean') row.daily_heartbeat = dailyHeartbeat;
  const { error } = await client.from(SETTINGS_TABLE).upsert(row, { onConflict: 'id' });
  if (error) {
    if (isMissingTableError(error)) return { ok: false, storage: 'migration_pending' };
    throw new Error(error.message);
  }
  return { ok: true, storage: 'database' };
}

/**
 * Remembers that today's "nothing new" ping was delivered, so a retry inside
 * the same day does not message the admin twice.
 */
async function touchHeartbeat(client, isoDate) {
  if (!client) return false;
  const { error } = await client
    .from(SETTINGS_TABLE)
    .update({ last_heartbeat_at: isoDate || new Date().toISOString() })
    .eq('id', 1);
  if (error) return false;
  return true;
}

module.exports = {
  SEEN_TABLE,
  RUNS_TABLE,
  SETTINGS_TABLE,
  isMissingTableError,
  toRow,
  listSeenIds,
  saveSeen,
  markNotified,
  listRecent,
  recordRun,
  listRuns,
  readSettings,
  saveSettings,
  touchHeartbeat
};
