'use strict';

const express = require('express');
const multer = require('multer');
const { badRequest, notFound, unavailable } = require('../lib/errors');
const { asString, isPlainObject, pick, sanitizeFileName, isUuid, isSlotKey } = require('../lib/validation');
const {
  DEFAULT_DOCUMENT_SLOTS,
  validateUploadedFile,
  resolveDocRule,
  isAllowedDocType
} = require('../lib/uploads');
const { getOrCreateProfile, checkDocumentQuota } = require('../lib/profile');
const { saveProfileUploadData } = require('../lib/profileUploadData');
const { serializeNotifications, countUnread } = require('../lib/notifications');
const { summarizeApplications } = require('../lib/orders');
const { createRateLimiter } = require('../lib/rateLimit');

/** Profile, documents, dashboard and reviews for the signed-in customer. */
function createAccountRoutes({ client, config, auth, logger, drive }) {
  const router = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

  const reviewLimiter = createRateLimiter({
    name: 'reviews',
    windowMs: 24 * 60 * 60 * 1000,
    max: 3,
    enabled: config.rateLimit.enabled,
    keyGenerator: (req) => `reviews:user:${req.user?.id || 'anonymous'}`
  });

  /**
   * Google Drive failures are the number one cause of "upload failed" reports.
   * Log the real reason (visible in Vercel logs via the request id) and answer
   * with a stable code the UI can turn into a Bangla explanation.
   */
  function driveFailure(error, stage) {
    logger.warn?.('[drive] upload step failed', {
      stage,
      code: error?.code || '',
      errorMessage: error?.message || String(error || '')
    });
    const failure = unavailable('Google Drive storage rejected the upload.', 'drive_upload_failed');
    failure.alwaysExpose = true;
    return failure;
  }

  const uploadLimiter = createRateLimiter({
    name: 'uploads',
    windowMs: 60 * 60 * 1000,
    max: 30,
    enabled: config.rateLimit.enabled,
    keyGenerator: (req) => `uploads:user:${req.user?.id || 'anonymous'}`
  });

  // ------------------------------------------------------------------ me
  router.get('/api/me', auth.requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const profile = await getOrCreateProfile(client, req.user, logger);

    let documents = [];
    const docsPrimary = await client
      .from('client_documents')
      .select('id, doc_type, file_name, mime_type, file_size, order_id, application_id, uploaded_by, doc_category, created_at, updated_at')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false });

    if (docsPrimary.error) {
      const fallback = await client
        .from('client_documents')
        .select('id, doc_type, file_name, mime_type, file_size, created_at, updated_at')
        .eq('user_id', req.user.id)
        .order('created_at', { ascending: false });
      if (fallback.error) throw new Error(fallback.error.message);
      documents = fallback.data || [];
    } else {
      documents = docsPrimary.data || [];
    }

    let documentSlots = DEFAULT_DOCUMENT_SLOTS;
    const { data: slots, error: slotsError } = await client
      .from('document_slots')
      .select('id, slot_key, title_bn, title_en, description_bn, description_en, accepted_kind, max_mb, target_user_id, sort_order')
      .eq('is_active', true)
      .or(`target_user_id.is.null,target_user_id.eq.${req.user.id}`)
      .order('sort_order', { ascending: true })
      .order('id', { ascending: true });

    if (!slotsError && Array.isArray(slots) && slots.length > 0) documentSlots = slots;

    res.json({
      user: { id: req.user.id, email: req.user.email },
      profile,
      documents,
      documentSlots,
      consent: { policyVersion: config.privacy.policyVersion, acceptedAt: profile.consent_at || null },
      limits: {
        maxDocuments: config.uploads.maxDocumentsPerUser,
        maxTotalMb: Math.round(config.uploads.maxTotalBytesPerUser / (1024 * 1024))
      }
    });
  });

  // ------------------------------------------------------------- profile
  router.put('/api/profile', auth.requireAuth, auth.requireSameOrigin, async (req, res) => {
    const profile = await getOrCreateProfile(client, req.user, logger);
    const body = req.body || {};

    const text = (key, max) => asString(body[key] ?? profile[key] ?? '', max);

    const payload = {
      full_name: text('full_name', 140),
      mobile_number: text('mobile_number', 32),
      date_of_birth: body.date_of_birth ? String(body.date_of_birth).slice(0, 10) : null,
      nid_number: text('nid_number', 60),
      gender: text('gender', 24),
      highest_education: text('highest_education', 60),
      district: text('district', 80),
      ssc_result_board: text('ssc_result_board', 140),
      hsc_result_board: text('hsc_result_board', 140),
      graduation_details: text('graduation_details', 200),
      full_address: text('full_address', 400)
    };

    if (isPlainObject(body.application_data)) {
      const serialized = JSON.stringify(body.application_data);
      if (serialized.length > 65536) throw badRequest('Profile data is too large.', 'payload_too_large');
      payload.application_data = body.application_data;
    }

    if (body.consent === true) payload.consent_at = new Date().toISOString();
    if (body.consent_policy_version) {
      payload.consent_policy_version = asString(body.consent_policy_version, 40);
    }

    let { data, error } = await client.from('profiles').update(payload).eq('id', req.user.id).select('*').single();

    if (error && /application_data|consent/i.test(error.message)) {
      const { application_data: _ad, consent_at: _ca, consent_policy_version: _cp, ...reduced } = payload;
      const retry = await client.from('profiles').update(reduced).eq('id', req.user.id).select('*').single();
      if (retry.error) throw new Error(retry.error.message);
      data = retry.data;
      error = null;
    }

    if (error) throw new Error(error.message);

    // The full career profile lives in its own tables (one profile row +
    // one row per job). A missing table must not break the save: the customer
    // already has their data in `profiles`.
    const uploadData = await saveProfileUploadData({
      client,
      userId: req.user.id,
      data: isPlainObject(body.application_data) ? body.application_data : {},
      logger
    });

    res.json({ profile: data, uploadData });
  });

  // ----------------------------------------------------------- documents
  router.post('/api/documents', auth.requireAuth, uploadLimiter, upload.single('file'), async (req, res) => {
    if (!drive?.isDriveConfigured?.(config)) {
      throw unavailable('Google Drive storage is not authorized yet.', 'drive_unavailable');
    }

    const docType = asString(req.body?.doc_type, 64);
    if (!isAllowedDocType(docType) && !isSlotKey(docType)) {
      return res.status(400).json({ error: 'Invalid document type.' });
    }

    const rule = await resolveDocRule(client, docType, req.user.id);
    const validationError = validateUploadedFile(docType, req.file, rule);
    if (validationError) return res.status(400).json({ error: validationError });

    // A profile photo replaces the previous file in place, so it must not be
    // blocked by the document/storage cap.
    if (docType !== 'profile_photo') {
      const quota = await checkDocumentQuota(client, req.user.id, config.uploads, req.file.size);
      if (!quota.ok) return res.status(429).json({ error: quota.error, code: 'quota_exceeded' });
    }

    // Optional linkage must point at an order the caller actually owns.
    let orderIdRef = null;
    if (req.body?.order_id) {
      const candidate = asString(req.body.order_id, 60);
      const { data: ownedOrder } = await client
        .from('payment_orders')
        .select('order_id')
        .eq('order_id', candidate)
        .eq('user_id', req.user.id)
        .maybeSingle();
      if (!ownedOrder) return res.status(400).json({ error: 'Order reference is invalid.' });
      orderIdRef = candidate;
    }

    const profile = await getOrCreateProfile(client, req.user, logger);

    let folders;
    try {
      folders = await drive.ensureClientFolders(profile, client, config);
    } catch (error) {
      throw driveFailure(error, 'ensureClientFolders');
    }
    const targetFolderId = rule.folder === 'photo' ? folders.photoFolderId : folders.docsFolderId;
    const cleanName = sanitizeFileName(req.file.originalname);

    if (docType === 'profile_photo') {
      const { data: existingPhotos } = await client
        .from('client_documents')
        .select('id, drive_file_id')
        .eq('user_id', req.user.id)
        .eq('doc_type', 'profile_photo');

      if (existingPhotos && existingPhotos.length > 0) {
        const oldPhoto = existingPhotos[0];
        let replaced;
        try {
          replaced = await drive.replaceDriveFile(
            {
              fileId: oldPhoto.drive_file_id,
              fileName: cleanName,
              mimeType: req.file.mimetype,
              buffer: req.file.buffer
            },
            config
          );
        } catch (error) {
          throw driveFailure(error, 'replaceDriveFile');
        }

        const { data: updatedDoc, error: updateError } = await client
          .from('client_documents')
          .update({
            file_name: cleanName,
            mime_type: req.file.mimetype,
            file_size: Number(replaced.size || req.file.size)
          })
          .eq('id', oldPhoto.id)
          .eq('user_id', req.user.id)
          .select('id, doc_type, file_name, mime_type, file_size, created_at, updated_at')
          .single();

        if (updateError) throw new Error(updateError.message);

        await client.from('profiles').update({ profile_photo_file_id: oldPhoto.drive_file_id }).eq('id', req.user.id);
        return res.status(200).json({ document: updatedDoc });
      }
    }

    let uploaded;
    try {
      uploaded = await drive.uploadBufferToDrive(
        {
          parentFolderId: targetFolderId,
          fileName: cleanName,
          mimeType: req.file.mimetype,
          buffer: req.file.buffer
        },
        config
      );
    } catch (error) {
      throw driveFailure(error, 'uploadBufferToDrive');
    }

    const docCategory = ['profile', 'service_request'].includes(String(req.body?.doc_category || ''))
      ? String(req.body.doc_category)
      : 'profile';

    const insertRow = {
      user_id: req.user.id,
      client_code: profile.client_code,
      doc_type: docType,
      file_name: cleanName,
      mime_type: req.file.mimetype,
      file_size: Number(uploaded.size || req.file.size),
      drive_file_id: uploaded.id,
      drive_folder_id: targetFolderId,
      uploaded_by: 'client',
      doc_category: docCategory,
      ...(orderIdRef ? { order_id: orderIdRef } : {})
    };

    let { data: inserted, error: insertError } = await client
      .from('client_documents')
      .insert(insertRow)
      .select('id, doc_type, file_name, mime_type, file_size, order_id, uploaded_by, doc_category, created_at, updated_at')
      .single();

    if (insertError && /uploaded_by|doc_category|order_id|application_id/i.test(insertError.message)) {
      const baseRow = pick(insertRow, [
        'user_id',
        'client_code',
        'doc_type',
        'file_name',
        'mime_type',
        'file_size',
        'drive_file_id',
        'drive_folder_id'
      ]);
      const retry = await client
        .from('client_documents')
        .insert(baseRow)
        .select('id, doc_type, file_name, mime_type, file_size, created_at, updated_at')
        .single();
      inserted = retry.data;
      insertError = retry.error;
    }

    if (insertError) {
      await drive.deleteDriveFile(uploaded.id, config).catch(() => {});
      throw new Error(insertError.message);
    }

    if (docType === 'profile_photo') {
      await client.from('profiles').update({ profile_photo_file_id: uploaded.id }).eq('id', req.user.id);
    }

    res.status(201).json({ document: inserted });
  });

  router.put('/api/documents/:id', auth.requireAuth, uploadLimiter, upload.single('file'), async (req, res) => {
    if (!drive?.isDriveConfigured?.(config)) throw unavailable('Google Drive storage is not authorized yet.', 'drive_unavailable');
    if (!isUuid(req.params.id)) throw notFound('Document not found.', 'not_found');

    const { data: existing, error: findError } = await client
      .from('client_documents')
      .select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (findError) throw new Error(findError.message);
    if (!existing) throw notFound('Document not found.', 'not_found');

    const rule = await resolveDocRule(client, existing.doc_type, req.user.id);
    const validationError = validateUploadedFile(existing.doc_type, req.file, rule);
    if (validationError) return res.status(400).json({ error: validationError });

    const cleanName = sanitizeFileName(req.file.originalname);
    const replaced = await drive.replaceDriveFile(
      {
        fileId: existing.drive_file_id,
        fileName: cleanName,
        mimeType: req.file.mimetype,
        buffer: req.file.buffer
      },
      config
    );

    const { data: updatedDoc, error: updateError } = await client
      .from('client_documents')
      .update({ file_name: cleanName, mime_type: req.file.mimetype, file_size: Number(replaced.size || req.file.size) })
      .eq('id', existing.id)
      .eq('user_id', req.user.id)
      .select('id, doc_type, file_name, mime_type, file_size, created_at, updated_at')
      .single();

    if (updateError) throw new Error(updateError.message);
    res.json({ document: updatedDoc });
  });

  router.get('/api/documents/:id/file', auth.requireAuth, async (req, res) => {
    if (!isUuid(req.params.id)) throw notFound('Document not found.', 'not_found');

    const { data: doc, error } = await client
      .from('client_documents')
      .select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!doc) throw notFound('Document not found.', 'not_found');

    const { stream } = await drive.getDriveFileStream(doc.drive_file_id, config);
    const inline = req.query.inline === '1';
    const safeName = sanitizeFileName(doc.file_name);

    res.setHeader('Content-Type', doc.mime_type);
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    // Neutralise script execution if a file is ever misinterpreted as HTML.
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
    res.setHeader('X-Content-Type-Options', 'nosniff');

    stream.on('error', () => {
      if (!res.headersSent) res.status(502).end('Failed to read file from storage');
    });
    stream.pipe(res);
  });

  router.delete('/api/documents/:id', auth.requireAuth, async (req, res) => {
    if (!isUuid(req.params.id)) throw notFound('Document not found.', 'not_found');

    const { data: doc, error } = await client
      .from('client_documents')
      .select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!doc) throw notFound('Document not found.', 'not_found');

    if (drive?.isDriveConfigured?.(config)) {
      await drive.deleteDriveFile(doc.drive_file_id, config).catch((err) => {
        logger.warn?.('[documents] drive delete failed', { errorMessage: err.message });
      });
    }

    const { error: deleteError } = await client.from('client_documents').delete().eq('id', doc.id).eq('user_id', req.user.id);
    if (deleteError) throw new Error(deleteError.message);

    if (doc.doc_type === 'profile_photo') {
      await client.from('profiles').update({ profile_photo_file_id: null }).eq('id', req.user.id);
    }

    res.json({ deleted: true, id: doc.id });
  });

  // ---------------------------------------------------- dashboard & inbox
  router.get('/api/dashboard-summary', auth.requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');

    const [ordersRes, appsRes, notifRes] = await Promise.all([
      client.from('payment_orders').select('order_id, payment_status, work_status, created_at').eq('user_id', req.user.id),
      client.from('job_applications').select('id, status').eq('user_id', req.user.id),
      client.from('notifications').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(25)
    ]);

    const orders = ordersRes.data || [];
    const apps = appsRes.data || [];
    const notifications = serializeNotifications(notifRes.data || []);

    const pendingOrders = orders.filter((order) =>
      ['Pending', 'Awaiting Payment', 'Order Received'].includes(order.work_status || 'Pending')
    ).length;
    const completedOrders = orders.filter((order) => order.work_status === 'Completed').length;
    const processingOrders = orders.filter((order) =>
      ['In Progress', 'Processing', 'Under Review', 'Payment Confirmed', 'Waiting for Customer'].includes(order.work_status)
    ).length;

    res.json({
      totalOrders: orders.length,
      pendingOrders,
      processingOrders,
      completedOrders,
      appSummary: summarizeApplications(apps),
      unreadNotifications: countUnread(notifications),
      notifications
    });
  });

  router.patch('/api/notifications/:id/read', auth.requireAuth, async (req, res) => {
    const notifId = String(req.params.id || '').trim();

    if (notifId === 'all') {
      const { error } = await client
        .from('notifications')
        .update({ is_read: true })
        .eq('user_id', req.user.id)
        .eq('is_read', false);
      if (error) throw new Error(error.message);
      return res.json({ updated: 'all' });
    }

    if (!isUuid(notifId)) throw badRequest('Invalid notification id.', 'invalid_id');

    const { data, error } = await client
      .from('notifications')
      .update({ is_read: true })
      .eq('id', notifId)
      .eq('user_id', req.user.id)
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    return res.json({ notification: serializeNotifications([data])[0] || null });
  });

  // -------------------------------------------------------------- reviews
  router.post('/api/reviews', auth.requireAuth, reviewLimiter, auth.requireSameOrigin, async (req, res) => {
    const orderId = asString(req.body?.orderId, 60);
    const rating = Math.round(Number(req.body?.rating || 0));
    const comment = asString(req.body?.comment, 600);

    if (!orderId || rating < 1 || rating > 5 || !comment) {
      throw badRequest('অর্ডার আইডি, রেটিং (১-৫) এবং মতামত লিখুন।', 'invalid_review');
    }

    const { data: order, error: orderError } = await client
      .from('payment_orders')
      .select('order_id, user_id, service_id, customer_name, payment_status, work_status')
      .eq('order_id', orderId)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (orderError) throw new Error(orderError.message);
    if (!order) throw notFound('Order not found.', 'not_found');
    if (order.work_status !== 'Completed' || order.payment_status !== 'Verified') {
      throw badRequest('শুধুমাত্র সম্পন্ন ও পেমেন্ট-যাচাইকৃত অর্ডারের জন্য রিভিউ দেওয়া যাবে।', 'order_not_completed');
    }

    const { data: created, error } = await client
      .from('service_reviews')
      .insert({
        order_id: order.order_id,
        user_id: req.user.id,
        service_id: order.service_id || null,
        customer_name: order.customer_name || 'Verified Customer',
        rating,
        comment,
        // Moderation required: admins approve before it appears publicly.
        is_approved: false
      })
      .select('id, order_id, service_id, customer_name, rating, comment, admin_reply, is_approved, created_at')
      .single();

    if (error) {
      if (/duplicate|unique/i.test(error.message)) {
        throw badRequest('এই অর্ডারের জন্য আপনি ইতিমধ্যেই রিভিউ দিয়েছেন।', 'duplicate_review');
      }
      throw new Error(error.message);
    }

    res.status(201).json({ review: created, pendingModeration: true });
  });

  // ------------------------------------------------------ account deletion
  router.delete('/api/account', auth.requireAuth, auth.requireSameOrigin, async (req, res) => {
    const confirmation = asString(req.body?.confirmation || req.query?.confirmation, 40);
    if (confirmation !== 'DELETE') {
      throw badRequest('Type DELETE to confirm account removal.', 'confirmation_required');
    }

    const { data: documents } = await client
      .from('client_documents')
      .select('id, drive_file_id')
      .eq('user_id', req.user.id);

    // 1. Remove stored files first: leaving personal documents in Drive after an
    //    account deletion is worse than leaving orphaned rows, and the rows are
    //    removed by the cascade below.
    let documentsRemoved = 0;
    const storageWarnings = [];
    if (drive?.isDriveConfigured?.(config) && Array.isArray(documents)) {
      for (const doc of documents) {
        try {
          await drive.deleteDriveFile(doc.drive_file_id, config);
          documentsRemoved += 1;
        } catch (err) {
          storageWarnings.push(doc.id);
          logger.warn?.('[account] drive delete failed during account removal', {
            documentId: doc.id,
            errorMessage: err.message
          });
        }
      }
    }

    // 2. Delete the login (cascades profiles, client_documents, notifications,
    //    service_reviews; payment records are retained with user_id = null as
    //    required for accounting). If this fails we abort BEFORE destroying any
    //    database rows, so the customer can safely retry.
    const { error: authError } = await client.auth.admin.deleteUser(req.user.id);
    if (authError) {
      logger.error?.('[account] auth user deletion failed', { errorMessage: authError.message });
      throw new Error('Account could not be deleted right now. Please try again or contact support.');
    }

    // 3. Belt and braces for schemas where a cascade is missing.
    try {
      await client.from('client_documents').delete().eq('user_id', req.user.id);
      await client.from('notifications').delete().eq('user_id', req.user.id);
      await client.from('profiles').delete().eq('id', req.user.id);
    } catch (err) {
      logger.warn?.('[account] post-deletion cleanup failed (cascade should already have removed these)', {
        errorMessage: err.message
      });
    }

    logger.info?.('[account] deleted', { userId: req.user.id, documentsRemoved, storageWarnings: storageWarnings.length });
    res.json({ deleted: true, documentsRemoved, storageWarnings: storageWarnings.length });
  });

  return router;
}

module.exports = { createAccountRoutes };
