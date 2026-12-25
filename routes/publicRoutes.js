'use strict';

/* global AbortSignal */

const express = require('express');
const { mapDbJobToFrontend, mapDbServiceToFrontend, mapPublicReview } = require('../lib/catalog');
const { isCredentialCryptoConfigured } = require('../lib/credentialCrypto');
const { ocrAssetStatus } = require('../lib/ocrAssets');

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
function createPublicRoutes({ client, anonClient, createAnonClient, config, drive, sheets, logger }) {
  const router = express.Router();

  /**
   * Read a public listing, preferring the service-role client but falling back
   * to the publishable key when that secret is missing or rejected. Both keys
   * belong to the same project, so the fallback changes nothing but the
   * credential — the admin panel writes through the service role regardless.
   */
  let lazyAnonClient;
  function anonDatabase() {
    if (anonClient !== undefined) return anonClient;
    if (lazyAnonClient === undefined) {
      try {
        lazyAnonClient = typeof createAnonClient === 'function' ? createAnonClient(config) : null;
      } catch (err) {
        logger.warn?.('[public] publishable-key client could not be created', { errorMessage: err.message });
        lazyAnonClient = null;
      }
    }
    return lazyAnonClient;
  }

  async function readListing(table, build) {
    const fallback = anonDatabase();
    const attempts = [];
    if (client) attempts.push(['service-role', client]);
    if (fallback && fallback !== client) attempts.push(['publishable', fallback]);

    let failure = null;
    for (const [label, db] of attempts) {
      try {
        const { data, error } = await build(db);
        if (!error) return { rows: data || [], failure: null, via: label };
        failure = { via: label, message: error.message };
        logger.warn?.(`[public] ${table} query rejected (${label} key)`, { errorMessage: error.message });
      } catch (err) {
        failure = { via: label, message: err.message };
        logger.warn?.(`[public] ${table} query threw (${label} key)`, { errorMessage: err.message });
      }
    }
    return { rows: null, failure: failure || { via: 'none', message: 'no database client configured' }, via: null };
  }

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
      maxItemsPerOrder: config.orders.maxItemsPerOrder,
      // The scanner UI only appears when a converter service is deployed.
      converterEnabled: Boolean(config.converter?.enabled),
      // Browser OCR needs no server: only the vendored engine files.
      documentScanEnabled: ocrAssetStatus().ready,
      converterMaxFiles: Math.min(10, Number(config.converter?.maxFiles) || 10)
    });
  });

  /**
   * Lightweight OCR asset check for the browser scanner's preflight. The engine
   * files are public assets anyway, so this leaks nothing and stays fast enough
   * to run before every scan (unlike /api/healthz, which probes Drive + DB).
   */
  
  router.get('/api/links', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const docLink = await getSiteLink(client, 'doc_upload_form');
    res.json({ doc_upload_url: docLink.url || '' });
  });

  router.get('/api/ocr/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const status = ocrAssetStatus();
    res.status(status.ready ? 200 : 503).json({ ok: status.ready, ...status });
  });

  router.get('/api/healthz', async (req, res) => {
    const checks = {
      supabase: Boolean(client),
      drive: drive?.isDriveConfigured?.(config) || false,
      sheets: sheets?.isSheetsConfigured?.(config) || false,
      credentialVault: isCredentialCryptoConfigured(config),
      converter: Boolean(config.converter?.enabled),
      documentScan: ocrAssetStatus().ready
    };

    // Live probe of the self-hosted OCR service: one URL tells the operator
    // whether the portal can actually reach it (optional feature, never fatal).
    const converter = { enabled: checks.converter, configured: Boolean(config.converter?.url), reachable: null };
    if (checks.converter && config.converter.url) {
      try {
        const probeStarted = Date.now();
        const probe = await fetch(`${config.converter.url}/health`, {
          headers: config.converter.secret ? { 'X-Internal-Secret': config.converter.secret } : {},
          signal: AbortSignal.timeout(2500)
        });
        converter.reachable = probe.ok;
        converter.status = probe.status;
        converter.latencyMs = Date.now() - probeStarted;
        const payload = await probe.json().catch(() => null);
        if (payload && typeof payload === 'object') {
          converter.version = payload.version || null;
          converter.tesseract = Boolean(payload.engine?.tesseract);
          converter.problems = Array.isArray(payload.engine?.problems) ? payload.engine.problems.slice(0, 5) : [];
        }
      } catch (error) {
        converter.reachable = false;
        converter.error = error?.name === 'TimeoutError' ? 'timeout' : error?.code || error?.name || 'unreachable';
      }
    }
    // A live read, so "connected" means the service-role key can actually see
    // rows (a reachable-but-unauthorised key still answers /auth/v1).
    const probe = await readListing('job_circulars', (db) => db.from('job_circulars').select('id').limit(1));
    const jobRows = probe.failure ? null : probe.rows.length;
    const databaseError = probe.failure ? probe.failure.message : null;
    // Live Drive probe: the most common upload failure is an expired refresh
    // token or a full Drive, and both are invisible from the browser.
    let driveStatus = { configured: checks.drive, reachable: null, error: null };
    if (checks.drive && typeof drive?.probeDrive === 'function') {
      driveStatus = await drive.probeDrive(config);
    } else if (checks.drive) {
      driveStatus = { configured: true, reachable: null, error: 'probe_unavailable' };
    }

    const degraded = !checks.supabase || !checks.credentialVault || Boolean(databaseError);
    res.status(degraded ? 503 : 200).json({
      status: degraded ? 'degraded' : 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      checks,
      database: { readable: !databaseError, via: probe.via, probe: jobRows, error: databaseError },
      converter,
      driveStatus,
      documentScan: ocrAssetStatus()
    });
  });

  router.get('/api/jobs', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!client && !anonDatabase()) return res.json({ jobs: null, reason: 'database_not_configured' });

    const { rows, failure } = await readListing('job_circulars', (db) =>
      db.from('job_circulars').select('*').order('id', { ascending: true })
    );

    if (failure) return res.json({ jobs: null, reason: 'query_failed', error: failure.message, via: failure.via });
    return res.json({ jobs: rows.filter(isPubliclyVisible).map(mapDbJobToFrontend) });
  });

  router.get('/api/services', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!client && !anonDatabase()) return res.json({ services: null, reason: 'database_not_configured' });

    const { rows, failure } = await readListing('service_packages', (db) =>
      db.from('service_packages').select('*').order('sort_order', { ascending: true }).order('id', { ascending: true })
    );

    if (failure) return res.json({ services: null, reason: 'query_failed', error: failure.message, via: failure.via });
    return res.json({ services: rows.filter(isPubliclyVisible).map(mapDbServiceToFrontend) });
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
