'use strict';

/**
 * Durable storage for circular lifecycle alerts (expiring-soon / expired).
 *
 * The table is created by
 * `supabase/migrations/20261219000001_circular_lifecycle_alerts.sql`.
 * Until an administrator has run that migration the API keeps working: every
 * read returns `storage: 'migration_pending'` and the alerts are derived from
 * the circulars on the fly (nothing is written, nothing fails).
 */

const MIGRATION_PENDING_CODES = new Set(['42P01', '42703', 'PGRST202', 'PGRST205']);

function isMigrationPending(error) {
  if (!error) return false;
  if (MIGRATION_PENDING_CODES.has(error.code)) return true;
  return /relation .*circular_alerts.* does not exist|column .* does not exist/i.test(error.message || '');
}

/**
 * Insert the alerts the scan produced. The unique index
 * (circular_id, kind, due_key) turns repeats into no-ops, so the same post can
 * never notify twice — and extending the deadline legitimately does again.
 */
async function syncCircularAlerts(client, alerts, { logger } = {}) {
  if (!client) return { ok: false, storage: 'unavailable', inserted: 0, reason: 'database_not_configured' };
  if (!Array.isArray(alerts) || alerts.length === 0) return { ok: true, storage: 'database', inserted: 0 };

  const rows = alerts.map((alert) => ({
    circular_id: alert.circularId,
    kind: alert.kind,
    due_key: alert.dueKey
  }));

  const { data, error } = await client
    .from('circular_alerts')
    .upsert(rows, { onConflict: 'circular_id,kind,due_key', ignoreDuplicates: true })
    .select('id');

  if (error) {
    if (isMigrationPending(error)) return { ok: false, storage: 'migration_pending', inserted: 0 };
    logger?.warn?.('[alerts] could not store lifecycle alerts', { errorMessage: error.message });
    return { ok: false, storage: 'error', inserted: 0, error: error.message };
  }

  return { ok: true, storage: 'database', inserted: Array.isArray(data) ? data.length : 0 };
}

/** Most recent alerts, newest first. */
async function listCircularAlerts(client, { limit = 30 } = {}) {
  if (!client) return { ok: false, storage: 'unavailable', alerts: [] };

  const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const { data, error } = await client
    .from('circular_alerts')
    .select('id, circular_id, kind, due_key, seen_at, created_at')
    .order('created_at', { ascending: false })
    .limit(safeLimit);

  if (error) {
    if (isMigrationPending(error)) return { ok: false, storage: 'migration_pending', alerts: [] };
    return { ok: false, storage: 'error', alerts: [], error: error.message };
  }

  return {
    ok: true,
    storage: 'database',
    alerts: (data || []).map((row) => ({
      id: row.id,
      circularId: row.circular_id,
      kind: row.kind,
      dueKey: row.due_key,
      seenAt: row.seen_at,
      createdAt: row.created_at
    }))
  };
}

async function countUnreadAlerts(client) {
  if (!client) return { ok: false, unread: 0, storage: 'unavailable' };

  const { count, error } = await client
    .from('circular_alerts')
    .select('id', { count: 'exact', head: true })
    .is('seen_at', null);

  if (error) {
    if (isMigrationPending(error)) return { ok: false, unread: 0, storage: 'migration_pending' };
    return { ok: false, unread: 0, storage: 'error', error: error.message };
  }

  return { ok: true, unread: count || 0, storage: 'database' };
}

/** Mark alerts as read — a single id list, or every unread alert. */
async function markCircularAlertsSeen(client, { ids = [], all = false } = {}) {
  if (!client) return { ok: false, storage: 'unavailable', updated: 0 };

  const patch = { seen_at: new Date().toISOString() };
  let query = client.from('circular_alerts').update(patch);

  if (!all) {
    const list = (Array.isArray(ids) ? ids : [])
      .map((id) => Number(id))
      .filter((id) => Number.isFinite(id));
    if (list.length === 0) return { ok: true, storage: 'database', updated: 0 };
    query = query.in('id', list);
  } else {
    query = query.is('seen_at', null);
  }

  const { data, error } = await query.select('id');
  if (error) {
    if (isMigrationPending(error)) return { ok: false, storage: 'migration_pending', updated: 0 };
    return { ok: false, storage: 'error', updated: 0, error: error.message };
  }

  return { ok: true, storage: 'database', updated: Array.isArray(data) ? data.length : 0 };
}

module.exports = { syncCircularAlerts, listCircularAlerts, countUnreadAlerts, markCircularAlertsSeen, isMigrationPending };
