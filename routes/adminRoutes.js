'use strict';

const express = require('express');
const { badRequest, notFound, unavailable } = require('../lib/errors');
const { ALLOWED_PAYMENT_STATUS, ALLOWED_WORK_STATUS } = require('../lib/sheetsStorage');
const { logAdminActivity, logSheetSync } = require('../lib/audit');
const { summarizeApplications } = require('../lib/orders');

const APPLICATION_STATUSES = new Set([
  'Order Received',
  'Information Verification',
  'Documents Under Review',
  'Application Processing',
  'Application Submitted',
  'Credentials / Confirmation Ready',
  'Completed',
  'On Hold',
  'Action Required',
  'Rejected / Unable to Process',
  'Cancelled'
]);

/**
 * Admin-only endpoints. Every route requires a valid session AND admin rights
 * (ADMIN_EMAILS or the admin_users table). All state changes are audited.
 */
function createAdminRoutes({ client, config, auth, logger, sheets }) {
  const router = express.Router();

  router.use('/api/admin', auth.requireAdmin);

  router.use('/api/admin', (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });

  
  // ------------------------------------------------------------------ links
  router.get('/api/admin/links', async (req, res) => {
    const docLink = await getSiteLink(client, 'doc_upload_form');
    res.json({
      doc_upload_url: docLink.url || '',
      updated_at: docLink.updated_at || null,
      updated_by: docLink.updated_by || null
    });
  });

  router.put('/api/admin/links', async (req, res) => {
    const url = req.body && req.body.doc_upload_url;
    const saved = await saveSiteLink(client, url, req.user?.email || 'admin', 'doc_upload_form');
    res.json({
      ok: true,
      doc_upload_url: saved.url || '',
      updated_at: saved.updated_at || null,
      updated_by: saved.updated_by || null
    });
  });

  router.get('/api/admin/whoami', (req, res) => {
    res.json({ email: req.user.email, id: req.user.id, isAdmin: true });
  });

  // --------------------------------------------------------------- orders
  router.get('/api/admin/orders', async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const paymentStatus = String(req.query.payment_status || '').trim();
    const workStatus = String(req.query.work_status || '').trim();

    let query = client.from('payment_orders').select('*').order('created_at', { ascending: false }).limit(limit);
    if (paymentStatus && ALLOWED_PAYMENT_STATUS.has(paymentStatus)) query = query.eq('payment_status', paymentStatus);
    if (workStatus && ALLOWED_WORK_STATUS.has(workStatus)) query = query.eq('work_status', workStatus);

    const { data, error } = await query;
    if (error) throw new Error(error.message);
    res.json({ orders: data || [] });
  });

  router.patch('/api/admin/orders/:orderId', async (req, res) => {
    const orderId = String(req.params.orderId || '').trim();
    if (!orderId) throw badRequest('Order id is required.', 'invalid_order_id');

    const body = req.body || {};
    const patch = {};
    if (body.payment_status !== undefined) {
      if (!ALLOWED_PAYMENT_STATUS.has(body.payment_status)) throw badRequest('Invalid payment status.', 'invalid_status');
      patch.payment_status = body.payment_status;
    }
    if (body.work_status !== undefined) {
      if (!ALLOWED_WORK_STATUS.has(body.work_status)) throw badRequest('Invalid work status.', 'invalid_status');
      patch.work_status = body.work_status;
    }
    if (body.admin_notes !== undefined) patch.admin_notes = String(body.admin_notes || '').slice(0, 2000);

    if (Object.keys(patch).length === 0) throw badRequest('Nothing to update.', 'empty_patch');

    const { data: existing, error: readError } = await client
      .from('payment_orders')
      .select('*')
      .eq('order_id', orderId)
      .maybeSingle();
    if (readError) throw new Error(readError.message);
    if (!existing) throw notFound('Order not found.', 'not_found');

    const { data: updated, error } = await client
      .from('payment_orders')
      .update(patch)
      .eq('order_id', orderId)
      .select('*')
      .single();
    if (error) throw new Error(error.message);

    await logAdminActivity(
      client,
      {
        adminUser: req.user.email || req.user.id,
        action: 'order_status_update',
        entityType: 'payment_orders',
        entityId: orderId,
        details: {
          before: {
            payment_status: existing.payment_status,
            work_status: existing.work_status,
            admin_notes: existing.admin_notes
          },
          after: patch,
          ip: req.ip
        }
      },
      logger
    );

    let sheetPushed = false;
    if (sheets?.isSheetsConfigured?.(config)) {
      try {
        sheetPushed = await sheets.updateSheetOrderStatus(
          orderId,
          {
            payment_status: updated.payment_status,
            work_status: updated.work_status,
            admin_notes: updated.admin_notes
          },
          config
        );
        await logSheetSync(
          client,
          {
            orderId,
            direction: 'to_sheet',
            status: 'success',
            details: { triggeredBy: req.user.email || 'admin', updated: sheetPushed }
          },
          logger
        );
      } catch (err) {
        await logSheetSync(
          client,
          { orderId, direction: 'to_sheet', status: 'failed', errorMessage: err.message },
          logger
        );
      }
    }

    res.json({ order: updated, sheetUpdated: sheetPushed });
  });

  // --------------------------------------------------------- applications
  router.patch('/api/admin/applications/:id', async (req, res) => {
    const applicationId = String(req.params.id || '').trim();
    const body = req.body || {};
    const status = String(body.status || '').trim();
    if (!APPLICATION_STATUSES.has(status)) throw badRequest('Invalid application status.', 'invalid_status');

    const { data: app, error: readError } = await client
      .from('job_applications')
      .select('*')
      .eq('id', applicationId)
      .maybeSingle();
    if (readError) throw new Error(readError.message);
    if (!app) throw notFound('Application not found.', 'not_found');

    const patch = { status };
    if (body.customer_note !== undefined) patch.customer_note = String(body.customer_note || '').slice(0, 1000);

    const { data: updated, error } = await client
      .from('job_applications')
      .update(patch)
      .eq('id', applicationId)
      .select('*')
      .single();
    if (error) throw new Error(error.message);

    const note = String(body.note || body.customer_note || '').slice(0, 1000);
    await client.from('application_status_history').insert({
      application_id: applicationId,
      user_id: app.user_id,
      old_status: app.status,
      new_status: status,
      note,
      is_customer_visible: body.customer_visible !== false,
      changed_by: req.user.email || 'admin'
    });

    if (app.user_id && body.notify !== false) {
      await client.from('notifications').insert({
        user_id: app.user_id,
        order_id: app.order_id,
        application_id: applicationId,
        title: `আবেদন আপডেট: ${app.job_title || 'Application'}`,
        message: `আপনার আবেদনের অবস্থা "${app.status}" থেকে "${status}"-এ পরিবর্তিত হয়েছে।${note ? ` ${note}` : ''}`
      });
    }

    await logAdminActivity(
      client,
      {
        adminUser: req.user.email || req.user.id,
        action: 'application_status_update',
        entityType: 'job_applications',
        entityId: applicationId,
        details: { before: app.status, after: status, note, ip: req.ip }
      },
      logger
    );

    res.json({ application: updated });
  });

  // --------------------------------------------------------------- reviews
  router.get('/api/admin/reviews', async (req, res) => {
    const approvedFilter = String(req.query.approved || 'all');
    let query = client
      .from('service_reviews')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(Math.min(200, Math.max(1, Number(req.query.limit) || 50)));

    if (approvedFilter === 'true') query = query.eq('is_approved', true);
    if (approvedFilter === 'false') query = query.eq('is_approved', false);

    const { data, error } = await query;
    if (error) throw new Error(error.message);
    res.json({ reviews: data || [] });
  });

  router.patch('/api/admin/reviews/:id', async (req, res) => {
    const reviewId = String(req.params.id || '').trim();
    const body = req.body || {};

    const patch = {};
    if (body.is_approved !== undefined) patch.is_approved = Boolean(body.is_approved);
    if (body.admin_reply !== undefined) patch.admin_reply = String(body.admin_reply || '').slice(0, 1000);
    if (Object.keys(patch).length === 0) throw badRequest('Nothing to update.', 'empty_patch');

    const { data, error } = await client
      .from('service_reviews')
      .update(patch)
      .eq('id', reviewId)
      .select('*')
      .single();
    if (error) throw new Error(error.message);

    await logAdminActivity(
      client,
      {
        adminUser: req.user.email || req.user.id,
        action: 'review_moderation',
        entityType: 'service_reviews',
        entityId: reviewId,
        details: { after: patch, ip: req.ip }
      },
      logger
    );

    res.json({ review: data });
  });

  // ---------------------------------------------------------------- sheets
  router.post('/api/admin/sheets/sync', async (req, res) => {
    if (!sheets?.isSheetsConfigured?.(config)) {
      throw unavailable('Google Sheets is not configured on this server.', 'sheets_unavailable');
    }

    const result = await sheets.fetchSheetOrderStatuses(config);
    if (!result.ok) {
      await logAdminActivity(
        client,
        {
          adminUser: req.user.email || req.user.id,
          action: 'sheets_sync_blocked',
          entityType: 'google_sheets',
          entityId: config.sheets.spreadsheetId,
          details: { reason: result.reason, headerCheck: result.headerCheck, ip: req.ip }
        },
        logger
      );
      return res.status(409).json({
        error:
          result.reason === 'header_mismatch'
            ? 'Sheet header row does not match the expected contract. No statuses were imported.'
            : 'Google Sheets is not configured.',
        reason: result.reason,
        headerCheck: result.headerCheck
      });
    }

    let updatedCount = 0;
    const skipped = [];
    for (const [orderId, live] of Object.entries(result.map)) {
      const { data: order } = await client
        .from('payment_orders')
        .select('order_id, payment_status, work_status, admin_notes, sheet_sync_status')
        .eq('order_id', orderId)
        .maybeSingle();

      if (!order) {
        skipped.push({ orderId, reason: 'unknown_order' });
        continue;
      }
      if (order.sheet_sync_status === 'failed') {
        skipped.push({ orderId, reason: 'sync_failed_previously' });
        continue;
      }

      const unchanged =
        order.payment_status === live.payment_status &&
        order.work_status === live.work_status &&
        order.admin_notes === live.admin_notes;
      if (unchanged) continue;

      const { error } = await client
        .from('payment_orders')
        .update({
          payment_status: live.payment_status,
          work_status: live.work_status,
          admin_notes: live.admin_notes
        })
        .eq('order_id', orderId);
      if (error) {
        skipped.push({ orderId, reason: error.message });
        continue;
      }
      updatedCount += 1;
      await logSheetSync(
        client,
        { orderId, direction: 'from_sheet', status: 'success', details: { live } },
        logger
      );
    }

    await logAdminActivity(
      client,
      {
        adminUser: req.user.email || req.user.id,
        action: 'sheets_sync',
        entityType: 'google_sheets',
        entityId: config.sheets.spreadsheetId,
        details: { updatedCount, skipped, rowCount: result.rowCount, ip: req.ip }
      },
      logger
    );

    res.json({ synced: true, updatedCount, skipped, rowCount: result.rowCount, headerCheck: result.headerCheck });
  });

  // ----------------------------------------------------------------- audit
  router.get('/api/admin/audit', async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const { data, error } = await client
      .from('admin_activity_logs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw new Error(error.message);
    res.json({ logs: data || [] });
  });

  router.get('/api/admin/applications/:id/summary', async (req, res) => {
    const { data, error } = await client
      .from('job_applications')
      .select('id, status, order_id, job_title, user_id')
      .eq('id', req.params.id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) throw notFound('Application not found.', 'not_found');
    res.json({ application: data, summary: summarizeApplications([data]) });
  });

  return router;
}

module.exports = { createAdminRoutes, APPLICATION_STATUSES };
