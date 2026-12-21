'use strict';

/**
 * One-way import of every Teletalk government post into `job_circulars`, so the
 * public site renders them as normal job cards (its own card layout, filters and
 * cart keep working — nothing about the public UI is rewritten for this).
 *
 * Safety rules baked in:
 *   * runs only when an admin explicitly clicks the button — never from cron,
 *     never from the watcher (the reminder path stays read-only);
 *   * `ignoreDuplicates: true` on (source, external_id), so re-running can never
 *     duplicate a card and can never overwrite a price the admin already set;
 *   * imported rows carry source='teletalk' + source_url/source_label, so the
 *     panel can tell them apart and anyone reading a card can reach the official
 *     notice;
 *   * only factual metadata is copied (title, organisation, vacancy count,
 *     publish/deadline dates, official apply link). Requirements, salary and
 *     fees are left empty rather than invented.
 */

const { extractJobs, SOURCE_LABEL, DEFAULT_LIST_URL } = require('./teletalkWatch');
const { fetchListingWithRetry } = require('./teletalkWatchRunner');
const { mapTeletalkJobToCircular, describeImport, IMPORT_SOURCE, DEFAULT_FEE } = require('./teletalkImport');

const TABLE = 'job_circulars';
const CHUNK = 100;

function isMissingColumnError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const message = String(error.message || '');
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    /column .* does not exist/i.test(message) ||
    /could not find the .* column/i.test(message) ||
    /schema cache/i.test(message)
  );
}

async function listImportedIds(client) {
  const ids = new Set();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await client
      .from(TABLE)
      .select('external_id')
      .eq('source', IMPORT_SOURCE)
      .range(from, from + 999);

    if (error) {
      if (isMissingColumnError(error)) return { ok: false, reason: 'migration_pending', ids };
      return { ok: false, reason: error.message, ids };
    }

    const rows = data || [];
    for (const row of rows) {
      const id = Number(row.external_id);
      if (Number.isInteger(id)) ids.add(id);
    }
    if (rows.length < 1000) break;
  }
  return { ok: true, reason: null, ids };
}

async function importTeletalkJobs({
  client,
  logger,
  fetchImpl,
  listUrl = process.env.TELETALK_LIST_URL || DEFAULT_LIST_URL,
  dryRun = false,
  fee = DEFAULT_FEE,
  now = new Date()
} = {}) {
  const startedAt = now;
  const summary = {
    ok: true,
    dryRun: Boolean(dryRun),
    status: 'ok',
    source: SOURCE_LABEL,
    startedAt: startedAt.toISOString(),
    total: 0,
    inserted: 0,
    existing: 0,
    skipped: 0,
    conflicts: 0,
    fee,
    preview: [],
    detail: ''
  };

  if (!client) {
    return { ...summary, ok: false, status: 'unavailable', detail: 'Backend is not configured.' };
  }

  let payload;
  try {
    payload = await fetchListingWithRetry({ fetchImpl, listUrl, logger });
  } catch (error) {
    logger?.warn?.('[teletalk-import] fetch failed', { reason: error?.message });
    return { ...summary, ok: false, status: 'fetch_failed', detail: error.message };
  }

  const jobs = extractJobs(payload);
  summary.total = jobs.length;
  if (!jobs.length) {
    return { ...summary, ok: false, status: 'empty_payload', detail: 'Teletalk API returned no government jobs.' };
  }

  const seen = await listImportedIds(client);
  if (!seen.ok && seen.reason === 'migration_pending') {
    return {
      ...summary,
      ok: false,
      status: 'migration_pending',
      detail: 'job_circulars needs the `source` / `external_id` columns — run the import SQL first.'
    };
  }
  if (!seen.ok) {
    return { ...summary, ok: false, status: 'storage_error', detail: seen.reason };
  }

  const rows = [];
  for (const job of jobs) {
    const mapped = mapTeletalkJobToCircular(job, { fee, now });
    if (!mapped) {
      summary.skipped += 1;
      continue;
    }
    if (seen.ids.has(mapped.external_id)) {
      summary.existing += 1;
      continue;
    }
    // A single API response can (rarely) repeat an id; keep the first.
    if (rows.some((row) => row.external_id === mapped.external_id)) {
      summary.skipped += 1;
      continue;
    }
    rows.push(mapped);
  }

  summary.preview = rows.slice(0, 5).map((row) => ({
    externalId: row.external_id,
    title: row.title,
    org: row.org,
    vacancy: row.vacancies_en,
    endDate: row.end_date,
    fee: row.fee,
    officialUrl: row.official_url
  }));

  if (dryRun) {
    summary.inserted = 0;
    summary.wouldInsert = rows.length;
    summary.finishedAt = now.toISOString();
    return summary;
  }

  let inserted = 0;
  summary.conflicts = 0;

  for (let index = 0; index < rows.length; index += CHUNK) {
    const chunk = rows.slice(index, index + CHUNK);
    const { error } = await client
      .from(TABLE)
      .upsert(chunk, { onConflict: 'source,external_id', ignoreDuplicates: true });

    if (!error) {
      inserted += chunk.length;
      continue;
    }

    if (isMissingColumnError(error)) {
      logger?.warn?.('[teletalk-import] insert failed', { reason: error?.message, at: index });
      return {
        ...summary,
        ok: false,
        status: 'migration_pending',
        inserted,
        detail: error.message
      };
    }

    // A single row can collide with an existing row (e.g. the same GJOB code
    // was typed in by hand earlier). Retry one by one so the other 428 cards
    // still land instead of the whole import failing.
    logger?.warn?.('[teletalk-import] chunk rejected, retrying row by row', { reason: error?.message, at: index });
    for (const row of chunk) {
      const single = await client
        .from(TABLE)
        .upsert(row, { onConflict: 'source,external_id', ignoreDuplicates: true });
      if (single?.error) {
        summary.conflicts += 1;
        summary.lastError = summary.lastError || single.error.message;
      } else {
        inserted += 1;
      }
    }
  }

  summary.inserted = inserted;
  summary.finishedAt = now.toISOString();

  // Nothing landed at all -> this is a failure, not a quiet day.
  if (!inserted && rows.length) {
    return {
      ...summary,
      ok: false,
      status: 'insert_failed',
      detail: summary.lastError || 'No row could be inserted.'
    };
  }
  delete summary.lastError;
  summary.detail =
    `${inserted} of ${jobs.length} Teletalk posts added to the public site` +
    (summary.conflicts ? `, ${summary.conflicts} skipped as duplicates` : '') + '.';
  logger?.info?.(describeImport(summary));

  return summary;
}

/**
 * How many cards the public site can actually see right now. Used by the
 * dashboard so "ইমপোর্ট হয়েছে" আর "সাইটে দেখা যাচ্ছে" আলাদা করে বোঝা যায়.
 */
async function countPublicCards(client) {
  if (!client) return { available: false, total: 0, imported: 0 };
  try {
    const [all, imported] = await Promise.all([
      client.from(TABLE).select('id', { count: 'exact', head: true }),
      client.from(TABLE).select('id', { count: 'exact', head: true }).eq('source', IMPORT_SOURCE)
    ]);
    if (all.error || imported.error) return { available: false, total: 0, imported: 0 };
    return { available: true, total: Number(all.count || 0), imported: Number(imported.count || 0) };
  } catch {
    return { available: false, total: 0, imported: 0 };
  }
}

module.exports = { importTeletalkJobs, listImportedIds, countPublicCards, TABLE, CHUNK };
