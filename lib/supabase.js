'use strict';

const { createClient } = require('@supabase/supabase-js');

/**
 * Server-side Supabase client factory.
 *
 * The service-role client bypasses RLS and must never reach the browser.
 * Returns null when no service-role key is configured so routes can answer 503
 * instead of crashing at import time.
 */
function createAdminClient(config, overrides = {}) {
  const url = config?.supabase?.url;
  const key = config?.supabase?.serviceRoleKey;
  if (!url || !key) return null;

  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      headers: { 'x-application-name': 'job-sathi-server' }
    },
    ...overrides
  });
}

/** Health probe: verifies the client exists and can reach the auth service. */
async function checkSupabaseHealth(client) {
  if (!client) return { ok: false, reason: 'not_configured' };
  try {
    const { error } = await client.auth.getUser('');
    // A 401-style "missing token" response still proves the service is reachable.
    if (error && /fetch|network|ENOTFOUND|ECONN/i.test(error.message || '')) {
      return { ok: false, reason: 'unreachable', detail: error.message };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: 'unreachable', detail: err.message };
  }
}

/**
 * Read-only client that uses the publishable (anon) key.
 *
 * The public job/service listings are exactly what an unauthenticated visitor
 * may read, so they must not depend on the service-role secret being valid.
 * When the admin client is missing or its key is rejected, the listings fall
 * back to this client and RLS decides what is visible.
 */
function createPublicClient(config) {
  const url = config?.supabase?.url;
  const key = config?.supabase?.anonKey;
  if (!url || !key) return null;

  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      headers: { 'x-application-name': 'job-sathi-public' }
    }
  });
}

module.exports = { createAdminClient, createPublicClient, checkSupabaseHealth };
