'use strict';

const express = require('express');
const { mapDbJobToFrontend, mapDbServiceToFrontend, mapPublicReview } = require('../lib/catalog');
const { isCredentialCryptoConfigured } = require('../lib/credentialCrypto');

/**
 * Publication rule, kept identical to the admin panel.
 *
 * The panel (`job-Shatha-admin/lib/…`, `server.js`) treats a row as published
 * unless `is_active` is explicitly `false` — it displays `isActive !== false`.
 * lib/pricing.js and lib/orders.js in this app already follow the same rule.
 *
 * A strict `.eq('is_active', true)` on the public listings disagreed with both:
 * rows whose flag was never written (NULL) showed up in the panel but were
 * invisible on the site — exactly the "admin data does not appear" symptom.
 * Filtering here (instead of in PostgREST) keeps the two apps in lock-step
 * without touching the database.
 */
function isPubliclyVisible(row) {
  return Boolean(row) && row.is_active !== false;
}

/**
 * Unauthenticated routes. Everything here is read-only and rate limited.
 */
function createPublicRoutes({ client, config, drive, sheets, logger }) {
  const router = express.Router();

  router.get('/api/public-config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      supabaseUrl: config.supabase.url,
      supabaseAnonKey: config.supabase.anonKey,
      backendReady: Boolean(client),
      driveConfigured: drive?.isDriveConfigured?.(config) || false,
      credentialVaultReady: isCredentialCryptoConfigured(config),
      requireAuthForOrders: config.orders.requireAuth,
      sheetsSyncEnabled: sheets?.isSheetsConfigured?.(config) || false,
      privacyPolicyVersion: config.privacy.policyVersion,
      maxItemsPerOrder: config.orders.maxItemsPerOrder
    });
  });

  router.get('/api/healthz', async (req, res) => {
    const checks = {
      supabase: Boolean(client),
      drive: drive?.isDriveConfigured?.(config) || false,
      sheets: sheets?.isSheetsConfigured?.(config) || false,
      credentialVault: isCredentialCryptoConfigured(config)
    };
    // A live read, so "connected" means the service-role key can actually see
    // rows (a reachable-but-unauthorised key still answers /auth/v1).
    let jobRows = null;
    let databaseError = null;
    if (client) {
      const { data, error } = await client.from('job_circulars').select('id').limit(1);
      if (error) databaseError = error.message;
      else jobRows = Array.isArray(data) ? data.length : 0;
    }
    const degraded = !checks.supabase || !checks.credentialVault || Boolean(databaseError);
    res.status(degraded ? 503 : 200).json({
      status: degraded ? 'degraded' : 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      checks,
      database: { readable: databaseError ? false : Boolean(client), probe: jobRows, error: databaseError }
    });
  });

  router.get('/api/jobs', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!client) return res.json({ jobs: null, reason: 'database_not_configured' });

    const { data, error } = await client.from('job_circulars').select('*').order('id', { ascending: true });

    if (error) {
      logger.warn?.('[public] jobs query failed', { errorMessage: error.message });
      return res.json({ jobs: null, reason: 'query_failed', error: error.message });
    }
    return res.json({ jobs: (data || []).filter(isPubliclyVisible).map(mapDbJobToFrontend) });
  });

  router.get('/api/services', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!client) return res.json({ services: null, reason: 'database_not_configured' });

    const { data, error } = await client
      .from('service_packages')
      .select('*')
      .order('sort_order', { ascending: true })
      .order('id', { ascending: true });

    if (error) {
      logger.warn?.('[public] services query failed', { errorMessage: error.message });
      return res.json({ services: null, reason: 'query_failed', error: error.message });
    }
    return res.json({ services: (data || []).filter(isPubliclyVisible).map(mapDbServiceToFrontend) });
  });

  router.get('/api/reviews', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!client) return res.json({ reviews: [] });

    const { data, error } = await client
      .from('service_reviews')
      .select('id, order_id, service_id, customer_name, rating, comment, admin_reply, created_at')
      .eq('is_approved', true)
      .order('created_at', { ascending: false })
      .limit(20);

    if (error) return res.json({ reviews: [] });
    return res.json({ reviews: (data || []).map(mapPublicReview) });
  });

  return router;
}

module.exports = { createPublicRoutes };
