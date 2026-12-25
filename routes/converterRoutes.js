'use strict';

const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { badRequest, notFound, unavailable } = require('../lib/errors');
const { asString, isPlainObject, isUuid } = require('../lib/validation');
const { createRateLimiter } = require('../lib/rateLimit');
const {
  getOrCreateProfileUploadData,
  getWorkExperiences,
  saveAndVerifyProfileUploadData
} = require('../lib/profileUploadData');

const ALLOWED_EXTS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.docx']);
const ALLOWED_MIMES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/octet-stream'
]);
const MAX_CONVERTER_BYTES = 10 * 1024 * 1024;

function validateConverterFile(file) {
  if (!file || !file.buffer || file.buffer.length === 0) {
    return 'Uploaded file is empty.';
  }
  if (file.buffer.length > MAX_CONVERTER_BYTES) {
    return 'File exceeds the 10 MB limit.';
  }
  const name = String(file.originalname || '');
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : '';
  if (!ALLOWED_EXTS.has(ext)) {
    return `Unsupported file type '${ext || 'unknown'}'. Allowed: PDF, JPG, JPEG, PNG, DOCX.`;
  }
  const mime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
  if (mime && !ALLOWED_MIMES.has(mime)) {
    return `Unsupported MIME type: ${mime}`;
  }
  // Magic-byte signature check
  const buf = file.buffer;
  if (buf.length < 4) return 'Uploaded file is corrupted.';
  if (ext === '.pdf' && buf.subarray(0, 4).toString('ascii') !== '%PDF') {
    return 'File content does not match the declared file type (PDF).';
  }
  if ((ext === '.jpg' || ext === '.jpeg') && !(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) {
    return 'File content does not match the declared file type (JPEG).';
  }
  if (ext === '.png' && !(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) {
    return 'File content does not match the declared file type (PNG).';
  }
  if (ext === '.docx' && !(buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04)) {
    return 'File content does not match the declared file type (DOCX).';
  }
  return null;
}

/**
 * Clean Document Processing Pipeline Routes (v2):
 * UPLOAD -> SCAN (FastAPI: MarkItDown + PyMuPDF + Tesseract ben+eng)
 *        -> UNIFIED TEXT -> STRUCTURED EXTRACTION
 *        -> SAVE TO public.profile_upload_data & public.profile_work_experiences
 *        -> RETURN VERIFIED DB DATA TO POPULATE THE EXISTING PROFILE FORM.
 */
function createConverterRoutes({ client, config, auth, logger }) {
  const router = express.Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_CONVERTER_BYTES, files: 10 }
  });

  const extractLimiter = createRateLimiter({
    name: 'converter-extract',
    windowMs: 60 * 60 * 1000,
    max: 30,
    enabled: config.rateLimit.enabled,
    keyGenerator: (req) => `converter:user:${req.user?.id || 'anonymous'}`
  });

  async function persistImportAudit(userId, docType, extractorRes) {
    const sessionId = crypto.randomUUID();
    const docs = Array.isArray(extractorRes.documents) ? extractorRes.documents : [];
    try {
      const { error: sessErr } = await client.from('document_import_sessions').insert({
        id: sessionId,
        user_id: userId,
        status: 'review_required',
        source: 'doc_processor_v2',
        source_doc_count: docs.length,
        document_count: docs.length,
        parser_version: asString(extractorRes.parser_version, 24) || '2.0.0',
        conflicts: extractorRes.conflicts || [],
        draft: extractorRes.profile_data || {}
      });

      if (!sessErr && docs.length > 0) {
        const rows = docs.map((doc) => ({
          session_id: sessionId,
          user_id: userId,
          file_name: asString(doc.file_name, 200),
          doc_type: asString(docType, 64),
          detected_category: asString(doc.detected_category, 64) || 'other',
          checksum: asString(doc.checksum, 128),
          extraction_method: asString(doc.extraction_method, 64),
          engine: 'markitdown+pymupdf+tesseract',
          status: 'extracted',
          extracted_text: String(doc.unified_text || doc.extracted_text || '').slice(0, 120000),
          character_count: String(doc.raw_text || doc.extracted_text || '').length,
          extracted_data: doc.fields || {},
          approved_data: extractorRes.profile_data || {},
          parser_version: asString(extractorRes.parser_version, 24) || '2.0.0'
        }));
        await client.from('document_extractions').insert(rows);
      }
    } catch (err) {
      logger.warn?.('[converter] Audit table write skipped', { errorMessage: err.message });
    }
    return sessionId;
  }

  // POST /api/converter/extract
  router.post(
    '/api/converter/extract',
    auth.requireAuth,
    auth.requireSameOrigin,
    extractLimiter,
    upload.array('files', 10),
    async (req, res) => {
      const files = Array.isArray(req.files) ? req.files : [];
      if (files.length === 0) {
        throw badRequest('Please upload at least one PDF, JPG, JPEG, PNG, or DOCX document.');
      }

      for (const file of files) {
        const validationErr = validateConverterFile(file);
        if (validationErr) throw badRequest(validationErr, 'invalid_document');
      }

      const docType = asString(req.body?.doc_type, 64);
      const form = new FormData();
      if (docType) form.append('doc_type', docType);
      for (const file of files) {
        const blob = new Blob([file.buffer], { type: file.mimetype || 'application/octet-stream' });
        form.append('files', blob, file.originalname || 'document');
      }

      const headers = {};
      if (config.converter?.internalSecret) {
        headers['X-Internal-Secret'] = config.converter.internalSecret;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.converter?.timeoutMs || 60000);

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
          throw badRequest(body.detail || 'Document processing failed.', 'extraction_failed');
        }
        extractorRes = body;
      } catch (err) {
        if (err.statusCode) throw err;
        logger.error?.('[converter] Python processing service unavailable', { errorMessage: err.message });
        throw unavailable(
          'Document processing service is currently unavailable. Please ensure the Python doc-processor service is running.',
          'converter_unavailable'
        );
      } finally {
        clearTimeout(timer);
      }

      // 1. Save full raw/unified text and field provenance in audit tables
      const sessionId = await persistImportAudit(req.user.id, docType, extractorRes);

      // 2. Non-destructively save extracted structured data into public.profile_upload_data
      //    and append any new extracted rows into public.profile_work_experiences.
      let savedResult = null;
      try {
        const extractedProfile = isPlainObject(extractorRes.profile_data) ? extractorRes.profile_data : {};
        const extractedExps = Array.isArray(extractorRes.work_experiences) ? extractorRes.work_experiences : [];
        savedResult = await saveAndVerifyProfileUploadData(
          client,
          req.user,
          extractedProfile,
          extractedExps.length > 0 ? extractedExps : undefined,
          {
            onlyNonEmpty: true,
            appendWorkExperiences: true,
            profileStatus: 'draft',
            logger
          }
        );
      } catch (err) {
        logger.warn?.('[converter] Failed to persist extracted profile into profile_upload_data', {
          errorMessage: err.message
        });
        // Fallback: still attempt to return current DB profile
        const existingProfile = await getOrCreateProfileUploadData(client, req.user, logger).catch(() => null);
        const existingExps = existingProfile ? await getWorkExperiences(client, existingProfile.id).catch(() => []) : [];
        savedResult = { profile: existingProfile, workExperiences: existingExps, verified: false };
      }

      res.status(200).json({
        ok: true,
        sessionId,
        status: 'saved_to_database',
        parserVersion: extractorRes.parser_version || '2.0.0',
        unified_text: extractorRes.unified_text || '',
        documents: extractorRes.documents || [],
        merged_fields: extractorRes.merged_fields || {},
        profile_data: extractorRes.profile_data || {},
        conflicts: extractorRes.conflicts || [],
        profile: savedResult?.profile || null,
        workExperiences: savedResult?.workExperiences || [],
        verified: Boolean(savedResult?.verified)
      });
    }
  );

  // GET /api/converter/sessions/:id
  router.get('/api/converter/sessions/:id', auth.requireAuth, async (req, res) => {
    const sessionId = req.params.id;
    if (!isUuid(sessionId)) throw badRequest('Invalid session ID.', 'invalid_session_id');

    const { data: sess, error } = await client
      .from('document_import_sessions')
      .select('*')
      .eq('id', sessionId)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (error || !sess) throw notFound('Import session not found.');

    const { data: exts } = await client
      .from('document_extractions')
      .select('*')
      .eq('session_id', sessionId)
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: true });

    res.json({ session: sess, extractions: exts || [] });
  });

  // POST /api/converter/sessions/:id/confirm (save customer-edited values into profile_upload_data)
  router.post('/api/converter/sessions/:id/confirm', auth.requireAuth, auth.requireSameOrigin, async (req, res) => {
    const sessionId = req.params.id;
    if (!isUuid(sessionId)) throw badRequest('Invalid session ID.', 'invalid_session_id');

    const fields = isPlainObject(req.body?.fields) ? req.body.fields : {};
    const workExperiences = Array.isArray(req.body?.work_experiences) ? req.body.work_experiences : undefined;

    const saved = await saveAndVerifyProfileUploadData(client, req.user, fields, workExperiences, {
      onlyNonEmpty: false,
      profileStatus: 'submitted',
      logger
    });

    try {
      await client
        .from('document_import_sessions')
        .update({ status: 'completed', confirmed_at: new Date().toISOString(), approved: fields })
        .eq('id', sessionId)
        .eq('user_id', req.user.id);
    } catch (_) {
      /* non-fatal */
    }

    res.json({
      ok: true,
      status: 'completed',
      verified: saved.verified,
      profile: saved.profile,
      workExperiences: saved.workExperiences
    });
  });

  return router;
}

module.exports = { createConverterRoutes, validateConverterFile };

