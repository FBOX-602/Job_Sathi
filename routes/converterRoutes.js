'use strict';

const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { badRequest, notFound, unavailable } = require('../lib/errors');
const { asString, isPlainObject, isUuid } = require('../lib/validation');
const { validateUploadedFile } = require('../lib/uploads');
const { getOrCreateProfile } = require('../lib/profile');
const { createRateLimiter } = require('../lib/rateLimit');

const CONVERTER_RULE = {
  maxBytes: 5 * 1024 * 1024,
  mimes: ['image/jpeg', 'image/png', 'application/pdf'],
  exts: ['.jpg', '.jpeg', '.png', '.pdf'],
  folder: 'docs'
};

// In-memory session store used when the optional SQL migration has not yet been applied.
const memorySessions = new Map();

function buildProfileUpdateFromApprovedFields(approved, existingProfile) {
  const existingApp = isPlainObject(existingProfile?.application_data) ? { ...existingProfile.application_data } : {};
  const clean = (k, max = 200) => {
    const val = approved[k];
    if (val === undefined || val === null) return undefined;
    const s = asString(val, max);
    return s || undefined;
  };

  const appKeys = [
    'name',
    'nameBn',
    'fatherName',
    'fatherNameBn',
    'motherName',
    'motherNameBn',
    'dob',
    'gender',
    'nationality',
    'nid',
    'birthReg',
    'passport',
    'phone',
    'email',
    'district',
    'presentVillage',
    'presentUpazila',
    'presentPostOffice',
    'presentPostCode',
    'permDistrict',
    'permVillage',
    'permUpazila',
    'permPostOffice',
    'permPostCode',
    'sscExam',
    'sscBoard',
    'sscRoll',
    'sscResultOnly',
    'sscGroup',
    'sscYear',
    'hscExam',
    'hscBoard',
    'hscRoll',
    'hscResultOnly',
    'hscGroup',
    'hscYear',
    'gradExam',
    'gradSubject',
    'gradUniversity',
    'gradResult',
    'gradYear',
    'gradDuration',
    'mastersExam',
    'mastersSubject',
    'mastersUniversity',
    'mastersResult',
    'mastersYear',
    'expOrganization',
    'expDesignation',
    'expFrom',
    'expTo',
    'computerSkill'
  ];

  for (const key of appKeys) {
    const v = clean(key, 240);
    if (v !== undefined) existingApp[key] = v;
  }

  if (existingApp.mastersExam || existingApp.mastersYear || existingApp.mastersUniversity) {
    existingApp.mastersApplicable = true;
  }
  if (existingApp.expOrganization || existingApp.expDesignation) {
    existingApp.expApplicable = true;
  }

  const sscSummary = [existingApp.sscBoard, existingApp.sscYear, existingApp.sscResultOnly].filter(Boolean).join(' • ');
  const hscSummary = [existingApp.hscBoard, existingApp.hscYear, existingApp.hscResultOnly].filter(Boolean).join(' • ');
  const gradSummary = [existingApp.gradExam, existingApp.gradSubject, existingApp.gradUniversity, existingApp.gradResult]
    .filter(Boolean)
    .join(' • ');

  let highestEdu = clean('highest_education', 60);
  if (!highestEdu) {
    if (existingApp.mastersExam || existingApp.mastersYear) highestEdu = 'Masters';
    else if (existingApp.gradExam || existingApp.gradYear) highestEdu = 'Honours';
    else if (existingApp.hscExam || existingApp.hscYear) highestEdu = 'HSC';
    else if (existingApp.sscExam || existingApp.sscYear) highestEdu = 'SSC';
  }

  const pickOrKeep = (incoming, current, max) => {
    const v = asString(incoming, max);
    return v || asString(current, max);
  };

  const rawDob = clean('dob', 10);
  const validDob = rawDob && /^\d{4}-\d{2}-\d{2}$/.test(rawDob) ? rawDob : existingProfile?.date_of_birth || null;

  return {
    full_name: pickOrKeep(existingApp.name || existingApp.nameBn, existingProfile?.full_name, 140),
    mobile_number: pickOrKeep(existingApp.phone, existingProfile?.mobile_number, 32),
    date_of_birth: validDob,
    nid_number: pickOrKeep(existingApp.nid, existingProfile?.nid_number, 60),
    gender: pickOrKeep(existingApp.gender, existingProfile?.gender, 24),
    highest_education: pickOrKeep(highestEdu, existingProfile?.highest_education, 60),
    district: pickOrKeep(existingApp.district, existingProfile?.district, 80),
    ssc_result_board: pickOrKeep(sscSummary, existingProfile?.ssc_result_board, 140),
    hsc_result_board: pickOrKeep(hscSummary, existingProfile?.hsc_result_board, 140),
    graduation_details: pickOrKeep(gradSummary, existingProfile?.graduation_details, 200),
    full_address: pickOrKeep(existingApp.presentVillage, existingProfile?.full_address, 400),
    application_data: existingApp
  };
}

/**
 * Offline Smart Document Converter & Automatic User Profile Builder routes.
 * Sends validated documents strictly to the self-hosted Python FastAPI service.
 */
function createConverterRoutes({ client, config, auth, logger }) {
  const router = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 10 } });

  const extractLimiter = createRateLimiter({
    name: 'converter-extract',
    windowMs: 60 * 60 * 1000,
    max: 30,
    enabled: config.rateLimit.enabled,
    keyGenerator: (req) => `converter:user:${req.user?.id || 'anonymous'}`
  });

  async function persistSessionAndExtractions(userId, docType, extractorRes) {
    const sessionId = crypto.randomUUID();
    const record = {
      id: sessionId,
      user_id: userId,
      status: 'review_required',
      source_doc_count: extractorRes.documents.length,
      conflicts: extractorRes.conflicts || [],
      merged_fields: extractorRes.merged_fields || {},
      documents: extractorRes.documents || [],
      approved_data: {},
      created_at: new Date().toISOString()
    };

    try {
      const { error: sessErr } = await client.from('document_import_sessions').insert({
        id: sessionId,
        user_id: userId,
        status: 'review_required',
        source_doc_count: extractorRes.documents.length,
        conflicts: extractorRes.conflicts || []
      });

      if (!sessErr) {
        const rows = (extractorRes.documents || []).map((doc) => ({
          session_id: sessionId,
          user_id: userId,
          file_name: asString(doc.file_name, 200),
          doc_type: asString(docType, 64),
          detected_category: asString(doc.detected_category, 64) || 'other',
          checksum: asString(doc.checksum, 128),
          extraction_method: asString(doc.extraction_method, 64),
          extracted_text: String(doc.extracted_text || '').slice(0, 60000),
          extracted_data: doc.fields || {},
          approved_data: extractorRes.merged_fields || {},
          parser_version: asString(extractorRes.parser_version, 24) || '1.0.0'
        }));

        if (rows.length > 0) {
          await client.from('document_extractions').insert(rows);
        }
      }
    } catch (err) {
      logger.warn?.('[converter] DB persistence fallback to memory', { errorMessage: err.message });
    }

    memorySessions.set(sessionId, record);
    return record;
  }

  async function loadOwnedSession(sessionId, userId) {
    if (!isUuid(sessionId)) throw badRequest('Invalid converter session ID.', 'invalid_session_id');
    const mem = memorySessions.get(sessionId);
    if (mem) {
      if (mem.user_id !== userId) throw notFound('Import session not found.');
      return mem;
    }

    const { data: sess, error } = await client
      .from('document_import_sessions')
      .select('*')
      .eq('id', sessionId)
      .eq('user_id', userId)
      .maybeSingle();

    if (error || !sess) throw notFound('Import session not found.');

    const { data: exts } = await client
      .from('document_extractions')
      .select('*')
      .eq('session_id', sessionId)
      .eq('user_id', userId)
      .order('created_at', { ascending: true });

    const merged = {};
    for (const row of exts || []) {
      Object.assign(merged, row.approved_data && Object.keys(row.approved_data).length ? row.approved_data : row.extracted_data || {});
    }

    return {
      ...sess,
      documents: (exts || []).map((e) => ({
        file_name: e.file_name,
        detected_category: e.detected_category,
        extraction_method: e.extraction_method,
        extracted_text: e.extracted_text,
        fields: e.extracted_data
      })),
      merged_fields: merged
    };
  }

  router.post(
    '/api/converter/extract',
    auth.requireAuth,
    auth.requireSameOrigin,
    extractLimiter,
    upload.array('files', 10),
    async (req, res) => {
      const files = Array.isArray(req.files) ? req.files : [];
      if (files.length === 0) {
        throw badRequest('Please upload at least one PDF, JPG, JPEG, or PNG document.');
      }

      for (const file of files) {
        const validationErr = validateUploadedFile('converter', file, CONVERTER_RULE);
        if (validationErr) throw badRequest(validationErr, 'invalid_document');
      }

      const docType = asString(req.body?.doc_type, 64);
      const form = new FormData();
      if (docType) form.append('doc_type', docType);
      for (const file of files) {
        const blob = new Blob([file.buffer], { type: file.mimetype });
        form.append('files', blob, file.originalname || 'document');
      }

      const headers = {};
      if (config.converter?.internalSecret) {
        headers['X-Internal-Secret'] = config.converter.internalSecret;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.converter?.timeoutMs || 45000);

      let extractorRes;
      try {
        const serviceUrl = config.converter?.serviceUrl || 'http://127.0.0.1:8001';
        const resp = await fetch(`${serviceUrl}/extract`, {
          method: 'POST',
          headers,
          body: form,
          signal: controller.signal
        });
        const body = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          throw badRequest(body.detail || 'Offline document processing failed.', 'extraction_failed');
        }
        extractorRes = body;
      } catch (err) {
        if (err.statusCode) throw err;
        logger.error?.('[converter] Python OCR service unavailable', { errorMessage: err.message });
        throw unavailable(
          'Offline OCR service is not running. Start the local Python doc-converter service and retry.',
          'converter_unavailable'
        );
      } finally {
        clearTimeout(timer);
      }

      const session = await persistSessionAndExtractions(req.user.id, docType, extractorRes);

      res.status(200).json({
        sessionId: session.id,
        status: session.status,
        parserVersion: extractorRes.parser_version || '1.0.0',
        documents: session.documents,
        merged_fields: session.merged_fields,
        conflicts: session.conflicts
      });
    }
  );

  router.get('/api/converter/sessions/:id', auth.requireAuth, async (req, res) => {
    const session = await loadOwnedSession(req.params.id, req.user.id);
    res.json({ session });
  });

  router.put('/api/converter/sessions/:id/preview', auth.requireAuth, auth.requireSameOrigin, async (req, res) => {
    const session = await loadOwnedSession(req.params.id, req.user.id);
    if (!isPlainObject(req.body?.fields)) {
      throw badRequest('Preview fields object is required.');
    }
    session.approved_data = req.body.fields;
    try {
      await client
        .from('document_extractions')
        .update({ approved_data: req.body.fields })
        .eq('session_id', session.id)
        .eq('user_id', req.user.id);
    } catch (_) {
      /* optional migration */
    }
    res.json({ ok: true, sessionId: session.id, approved_data: session.approved_data });
  });

  router.post('/api/converter/sessions/:id/confirm', auth.requireAuth, auth.requireSameOrigin, async (req, res) => {
    const session = await loadOwnedSession(req.params.id, req.user.id);

    // Idempotent confirmation: repeated confirms return current profile without duplicate writes.
    if (session.status === 'completed' || session.status === 'confirmed') {
      const currentProfile = await getOrCreateProfile(client, req.user, logger);
      return res.json({ ok: true, alreadyConfirmed: true, status: session.status, profile: currentProfile });
    }

    const rawFields = isPlainObject(req.body?.fields) ? req.body.fields : session.approved_data || {};
    const existingProfile = await getOrCreateProfile(client, req.user, logger);
    const updatePayload = buildProfileUpdateFromApprovedFields(rawFields, existingProfile);

    let { data: updatedProfile, error } = await client
      .from('profiles')
      .update(updatePayload)
      .eq('id', req.user.id)
      .select('*')
      .single();

    if (error && /application_data/i.test(error.message)) {
      const { application_data: _ignored, ...reduced } = updatePayload;
      const retry = await client.from('profiles').update(reduced).eq('id', req.user.id).select('*').single();
      if (retry.error) throw new Error(retry.error.message);
      updatedProfile = retry.data;
      error = null;
    }

    if (error) throw new Error(error.message);

    session.status = 'completed';
    session.approved_data = rawFields;
    try {
      await client
        .from('document_import_sessions')
        .update({ status: 'completed', confirmed_at: new Date().toISOString() })
        .eq('id', session.id)
        .eq('user_id', req.user.id);
      await client
        .from('document_extractions')
        .update({ approved_data: rawFields })
        .eq('session_id', session.id)
        .eq('user_id', req.user.id);
    } catch (_) {
      /* optional migration */
    }

    return res.json({
      ok: true,
      status: 'completed',
      profile: updatedProfile
    });
  });

  return router;
}

module.exports = { createConverterRoutes, buildProfileUpdateFromApprovedFields };
