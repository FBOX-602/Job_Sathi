'use strict';

/**
 * Profile helpers: provisioning and quota checks.
 */

function buildClientCode(sequence) {
  return `CLIENT-${String(sequence).padStart(4, '0')}`;
}

/**
 * Fetch the caller's profile, creating it when the auth trigger has not run.
 * Safe under concurrency: insert conflicts fall back to a re-read.
 */
async function getOrCreateProfile(client, user, logger = console) {
  const { data: existing, error } = await client.from('profiles').select('*').eq('id', user.id).maybeSingle();
  if (error) throw new Error(error.message);
  if (existing) return existing;

  const fullName = user.user_metadata?.full_name || user.user_metadata?.name || '';

  // Prefer the DB sequence when the hardening migration is applied.
  let clientCode = '';
  try {
    const { data: seq } = await client.rpc('next_client_code');
    if (typeof seq === 'string' && seq) clientCode = seq;
  } catch {
    /* sequence RPC absent */
  }

  if (!clientCode) {
    const { data: latest } = await client
      .from('profiles')
      .select('client_code')
      .order('created_at', { ascending: false })
      .limit(1);
    let next = 1;
    if (latest && latest.length > 0) {
      const parsed = parseInt(String(latest[0].client_code).replace(/\D+/g, ''), 10);
      if (!Number.isNaN(parsed)) next = parsed + 1;
    }
    clientCode = buildClientCode(next);
  }

  const { data: created, error: insertErr } = await client
    .from('profiles')
    .insert({ id: user.id, client_code: clientCode, full_name: fullName, email: user.email || '' })
    .select('*')
    .single();

  if (!insertErr) return created;

  // Unique violation (trigger or concurrent request won) → re-read.
  if (/duplicate|unique/i.test(insertErr.message || '')) {
    const { data: raced } = await client.from('profiles').select('*').eq('id', user.id).maybeSingle();
    if (raced) return raced;
  }

  logger.error?.('[profile] provisioning failed', { errorMessage: insertErr.message });
  throw new Error(insertErr.message);
}

/** Enforce per-user document quotas before uploading. */
async function checkDocumentQuota(client, userId, limits, incomingBytes = 0) {
  const { data, error } = await client.from('client_documents').select('file_size').eq('user_id', userId);
  if (error) throw new Error(error.message);

  const count = Array.isArray(data) ? data.length : 0;
  const totalBytes = (Array.isArray(data) ? data : []).reduce((sum, row) => sum + Number(row.file_size || 0), 0);

  if (count >= limits.maxDocumentsPerUser) {
    return {
      ok: false,
      error: `Document limit reached (${limits.maxDocumentsPerUser} files). Delete an old document before uploading a new one.`
    };
  }
  if (totalBytes + incomingBytes > limits.maxTotalBytesPerUser) {
    return {
      ok: false,
      error: `Storage limit reached (${Math.round(limits.maxTotalBytesPerUser / (1024 * 1024))} MB). Delete an old document before uploading a new one.`
    };
  }
  return { ok: true, count, totalBytes };
}

module.exports = { getOrCreateProfile, buildClientCode, checkDocumentQuota };
