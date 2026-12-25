'use strict';

/* global AbortSignal */

/**
 * Offline document converter API (customer-facing).
 *
 *   POST /api/converter/extract                 upload PDF/JPG/PNG → parsed draft
 *   GET  /api/converter/sessions/:id            re-open a review session
 *   PUT  /api/converter/sessions/:id/preview    save the customer's edits
 *   POST /api/converter/sessions/:id/confirm    write approved fields to the profile
 *
 * Guarantees:
 *   - every route is authenticated, same-origin and rate limited;
 *   - sessions are only readable by their owner (wrong id == wrong owner);
 *   - nothing is written to `profiles` until the customer confirms;
 *   - confirmation is idempotent and never blanks existing profile data;
 *   - the OCR service is called server-to-server with an internal secret, and
 *     the documents themselves are never persisted by this app.
 */

const express = require('express');
const multer = require('multer');
const { badRequest, notFound, unavailable } = require('../lib/errors');
const { createRateLimiter } = require('../lib/rateLimit');
const { getOrCreateProfile } = require('../lib/profile');
const { saveProfileUploadData } = require('../lib/profileUploadData');
const { matchesMagicBytes } = require('../lib/uploads');
const {
  buildDiagnostics,
  buildReviewView,
  mergeApprovedProfile,
  sanitizeApproved,
  sanitizeDraft
} = require('../lib/converter');
const { COLUMNS: PROFILE_COLUMNS } = require('../lib/profileUploadData');
const { createConverterStore } = require('../lib/converterStore');
const textParser = require('../lib/textParser');

const ALLOWED_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png']);
const MAX_FILES = 10;
const MAX_BYTES = 5 * 1024 * 1024;

const SLOT_KEY_RE = /^[a-z0-9_]{2,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Best field confidence of one document, for the audit row. */
function bestConfidence(fields) {
  let best = null;
  for (const entry of Object.values(fields || {})) {
    const value = Number(entry && entry.confidence);
    if (Number.isFinite(value) && value > 0 && (best === null || value > best)) best = value;
  }
  return best;
}

/** Slot key / upload id are optional, but a wrong one must not slip through. */
function optionalSlotKey(value) {
  const key = String(value || '').trim();
  return SLOT_KEY_RE.test(key) ? key : '';
}

function optionalDocumentId(value) {
  const id = String(value || '').trim();
  return UUID_RE.test(id) ? id : '';
}

/**
 * Give an unexpected failure a short fingerprint (`TypeError`, `db:23514 …`) so
 * the scan card can show what broke without leaking a raw stack to the browser.
 * Only errors the global handler reports as 5xx ever expose this.
 */
function attachDiagnostic(error) {
  if (!error || typeof error !== 'object') return error;
  if (Number(error.status) >= 400 && Number(error.status) < 500) return error;
  if (error.diagnostic) return error;
  const code = typeof error.code === 'string' && error.code.length <= 40 ? error.code : '';
  const name = error.name || 'Error';
  const message = String(error.message || '').slice(0, 120);
  error.diagnostic = code && !/^[A-Z]/.test(code) ? `${name}: ${code}` : `${name}: ${message}`;
  return error;
}

/** 5xx messages the customer must see (service not deployed / OCR missing). */
function operatorHint(message, code) {
  const error = unavailable(message, code);
  error.alwaysExpose = true;
  return error;
}

function createConverterRoutes({ client, config, auth, logger, fetchImpl }) {
  const router = express.Router();
  const converter = config.converter || {};
  const store = createConverterStore({ client, logger });
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_BYTES, files: MAX_FILES }
  });

  const extractLimiter = createRateLimiter({
    name: 'converter',
    windowMs: 60 * 60 * 1000,
    max: Math.max(1, Number(converter.hourlyLimit) || 30),
    enabled: config.rateLimit.enabled,
    keyGenerator: (req) => `converter:user:${req.user?.id || 'anonymous'}`
  });

  function requireEnabled() {
    if (!converter.enabled || !converter.url) {
      throw operatorHint(
        'ডকুমেন্ট স্ক্যানার সার্ভারে এখনো চালু করা হয়নি (CONVERTER_SERVICE_URL সেট করুন)। এখন সাধারণ আপলোড ব্যবহার করুন।',
        'converter_disabled'
      );
    }
  }

  function assertFiles(files) {
    if (!Array.isArray(files) || files.length === 0) {
      throw badRequest('অন্তত একটি ফাইল বেছে নিন (PDF, JPG বা PNG)।', 'files_missing');
    }
    if (files.length > MAX_FILES) {
      throw badRequest(`একবারে সর্বোচ্চ ${MAX_FILES}টি ফাইল দেওয়া যাবে।`, 'too_many_files');
    }
    for (const file of files) {
      const mime = String(file.mimetype || '').toLowerCase();
      if (!ALLOWED_MIMES.has(mime)) {
        throw badRequest(`"${file.originalname}" — শুধু PDF, JPG বা PNG ফাইল গ্রহণ করা হয়।`, 'unsupported_type');
      }
      if (!file.size || file.size > MAX_BYTES) {
        throw badRequest(`"${file.originalname}" — ফাইলটি ৫ MB-এর বড় বা খালি।`, 'file_too_large');
      }
      // The browser's MIME type is a hint only: check the real bytes too.
      if (!matchesMagicBytes(mime, file.buffer)) {
        throw badRequest(`"${file.originalname}" — ফাইলটি নষ্ট বা ভুয়া (signature মিলছে না)।`, 'invalid_signature');
      }
    }
  }

  async function callService(files) {
    const form = new FormData();
    for (const file of files) {
      form.append('files', new Blob([file.buffer], { type: file.mimetype }), file.originalname || 'document');
    }

    const headers = {};
    if (converter.secret) headers['X-Internal-Secret'] = converter.secret;

    let response;
    try {
      response = await doFetch(`${converter.url}/extract`, {
        method: 'POST',
        headers,
        body: form,
        signal: AbortSignal.timeout(Number(converter.timeoutMs) || 45000)
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw operatorHint('ডকুমেন্ট প্রসেসিং সময় শেষ হয়ে গেছে — ছোট ফাইল দিয়ে আবার চেষ্টা করুন।', 'converter_timeout');
      }
      logger.warn?.('[converter] service unreachable', { errorMessage: error?.message });
      throw operatorHint('ডকুমেন্ট সার্ভারে পৌঁছানো যায়নি — কিছুক্ষণ পর আবার চেষ্টা করুন।', 'converter_unreachable');
    }

    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const message = payload?.error || payload?.detail || `HTTP ${response.status}`;
      const code = payload?.code || 'converter_failed';
      logger.warn?.('[converter] service rejected the upload', { status: response.status, code, message });
      throw operatorHint(`ডকুমেন্ট প্রসেস করা যায়নি: ${message}`, code);
    }
    if (!payload || typeof payload !== 'object') {
      throw operatorHint('ডকুমেন্ট সার্ভিস ভুল উত্তর দিয়েছে।', 'converter_bad_response');
    }
    return payload;
  }

  // ----------------------------------------------------------------- extract
  router.post(
    '/api/converter/extract',
    auth.requireAuth,
    auth.requireSameOrigin,
    extractLimiter,
    upload.array('files', MAX_FILES),
    async (req, res, next) => {
      try {
        requireEnabled();
        const files = req.files || [];
        assertFiles(files);

        const payload = await callService(files);
        const draft = sanitizeDraft(payload.draft);
        const profile = await getOrCreateProfile(client, req.user, logger);

        const { session, storage, warning: sessionWarning } = await store.createSession({
          userId: req.user.id,
          status: 'review_required',
          draft,
          documentCount: files.length,
          parserVersion: draft.parserVersion
        });
        const extracted = await store.addExtractions({ sessionId: session.id, userId: req.user.id, files: payload.files || [] });
        const storageWarning = sessionWarning || extracted?.warning || '';

        logger.info?.('[converter] extraction complete', {
          userId: req.user.id,
          files: files.length,
          fields: Object.keys(draft.fields).length,
          storage,
          storedExtractions: extracted?.inserted ?? 0,
          ...(storageWarning ? { storageWarning } : {})
        });

        res.status(201).json({
          ok: true,
          sessionId: session.id,
          status: 'review_required',
          storage,
          ...(storageWarning ? { storageWarning } : {}),
          draft,
          review: buildReviewView(draft, profile),
          files: (payload.files || []).map((file) => ({
            filename: file.filename,
            size: file.size,
            documentType: file.documentType,
            engine: file.engine,
            pages: file.pages,
            warnings: Array.isArray(file.warnings) ? file.warnings : []
          }))
        });
      } catch (error) {
        next(error);
      }
    }
  );

  // --------------------------------------------------------------- text mode
  /**
   * Browser OCR mode: the customer's device reads the images (tesseract.js) and
   * posts the text here. No file ever leaves the browser, no Drive, no Python
   * service — just the parser and the database.
   */
  router.post('/api/converter/text', auth.requireAuth, auth.requireSameOrigin, extractLimiter, async (req, res, next) => {
    try {
      const documents = Array.isArray(req.body?.documents) ? req.body.documents : [];
      if (documents.length === 0) throw badRequest('আগে অন্তত একটি ডকুমেন্ট স্ক্যান করুন।', 'documents_missing');
      if (documents.length > MAX_FILES) throw badRequest(`একবারে সর্বোচ্চ ${MAX_FILES}টি ডকুমেন্ট।`, 'too_many_files');

      let totalChars = 0;
      const cleaned = documents.map((doc, index) => {
        const filename = String(doc?.filename || `document-${index + 1}`).slice(0, 120);
        const text = String(doc?.text || '');
        totalChars += text.trim().length;
        if (text.length > 20000) throw badRequest(`"${filename}" থেকে পাওয়া টেক্সট অনেক বড়।`, 'text_too_long');
        return {
          filename,
          text,
          mimeType: String(doc?.mimeType || 'image/*').slice(0, 60),
          slotKey: optionalSlotKey(doc?.slotKey),
          documentId: optionalDocumentId(doc?.documentId),
          pages: Array.isArray(doc?.pages)
            ? doc.pages.slice(0, 60).map((page) => ({
                page: Number(page?.page) || 0,
                method: ['text-layer', 'ocr', 'failed'].includes(String(page?.method)) ? String(page.method) : 'ocr',
                chars: Number(page?.chars) || 0
              }))
            : []
        };
      });
      if (totalChars > 100000) throw badRequest('একবারে অনেক বেশি টেক্সট — কয়েকটি ফাইল দিয়ে চেষ্টা করুন।', 'text_too_long');
      if (totalChars === 0) throw badRequest('ডকুমেন্ট থেকে কোনো টেক্সট পাওয়া যায়নি — ছবি পরিষ্কার কিনা দেখুন।', 'no_text');

      const results = cleaned.map((doc) => {
        const parsed = textParser.parseDocument(doc.text, doc.filename);
        // The client joins pages with a blank line; keep them apart so the
        // diagnostics can show the real text of each page.
        const chunks = String(doc.text || '').split(/\n{2,}/);
        parsed.pageTexts = chunks.length === (doc.pages?.length || 0) ? chunks : [doc.text];
        return parsed;
      });
      const merged = textParser.mergeDocuments(results, cleaned.map((doc) => doc.filename));
      const draft = sanitizeDraft({ ...merged, parserVersion: merged.parserVersion || textParser.PARSER_VERSION });

      const profile = await getOrCreateProfile(client, req.user, logger);
      const slotKeys = Array.from(new Set(cleaned.map((doc) => doc.slotKey).filter(Boolean)));
      const clientDocumentIds = Array.from(new Set(cleaned.map((doc) => doc.documentId).filter(Boolean)));

      const { session, storage, warning: sessionWarning } = await store.createSession({
        userId: req.user.id,
        status: 'review_required',
        draft,
        documentCount: cleaned.length,
        parserVersion: draft.parserVersion,
        source: 'browser_ocr',
        slotKeys,
        clientDocumentIds
      });
      const extracted = await store.addExtractions({
        sessionId: session.id,
        userId: req.user.id,
        files: results.map((result, index) => ({
          filename: cleaned[index].filename,
          mimeType: cleaned[index].mimeType,
          size: cleaned[index].text.length,
          checksum: '',
          documentType: result.documentType,
          engine: 'browser-ocr',
          text: cleaned[index].text,
          fields: result.fields,
          slotKey: cleaned[index].slotKey,
          documentId: cleaned[index].documentId,
          confidence: bestConfidence(result.fields)
        }))
      });

      const storageWarning = sessionWarning || extracted?.warning || '';
      logger.info?.('[converter] browser OCR text parsed', {
        userId: req.user.id,
        files: cleaned.length,
        chars: totalChars,
        fields: Object.keys(draft.fields).length,
        slots: slotKeys.length,
        documents: clientDocumentIds.length,
        storage,
        storedExtractions: extracted?.inserted ?? 0,
        ...(storageWarning ? { storageWarning } : {})
      });

      res.status(201).json({
        ok: true,
        mode: 'browser-ocr',
        sessionId: session.id,
        status: 'review_required',
        storage,
        ...(storageWarning ? { storageWarning } : {}),
        slots: slotKeys,
        documentIds: clientDocumentIds,
        draft,
        review: buildReviewView(draft, profile),
        diagnostics: buildDiagnostics({
          cleaned,
          results,
          draft,
          catalogue: PROFILE_COLUMNS
        }),
        files: results.map((result, index) => ({
          filename: cleaned[index].filename,
          documentType: result.documentType,
          examLevel: result.examLevel,
          engine: 'browser-ocr',
          slotKey: cleaned[index].slotKey || null,
          documentId: cleaned[index].documentId || null,
          textLength: result.textLength,
          pages: Array.isArray(cleaned[index].pages) ? cleaned[index].pages.length : 1,
          includedPages: Array.isArray(cleaned[index].pages)
            ? cleaned[index].pages.filter((page) => page && page.method !== 'failed').length
            : 1,
          warnings: result.warnings
        }))
      });
    } catch (error) {
      attachDiagnostic(error);
      next(error);
    }
  });

  // ----------------------------------------------------------------- session
  router.get('/api/converter/sessions/:id', auth.requireAuth, async (req, res, next) => {
    try {
      const { session, storage } = await store.getSession(req.params.id, req.user.id);
      if (!session) throw notFound('এই স্ক্যান সেশনটি পাওয়া যায়নি।', 'session_not_found');
      const profile = await getOrCreateProfile(client, req.user, logger);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({
        ok: true,
        storage,
        session: {
          id: session.id,
          status: session.status,
          approved: session.approved || {},
          documentCount: session.document_count || 0,
          createdAt: session.created_at,
          updatedAt: session.updated_at,
          confirmedAt: session.confirmed_at || null
        },
        draft: sanitizeDraft(session.draft),
        review: buildReviewView(sanitizeDraft(session.draft), profile)
      });
    } catch (error) {
      next(error);
    }
  });

  router.put(
    '/api/converter/sessions/:id/preview',
    auth.requireAuth,
    auth.requireSameOrigin,
    async (req, res, next) => {
      try {
        const { session } = await store.getSession(req.params.id, req.user.id);
        if (!session) throw notFound('এই স্ক্যান সেশনটি পাওয়া যায়নি।', 'session_not_found');
        if (session.status === 'confirmed') {
          throw badRequest('এই সেশনটি আগেই নিশ্চিত করা হয়েছে — নতুন স্ক্যান করুন।', 'session_confirmed');
        }

        const approved = sanitizeApproved(req.body?.approved);
        const updated = await store.updateSession(session.id, req.user.id, { approved, status: 'review_required' });
        res.json({ ok: true, sessionId: session.id, approved, storage: updated.storage });
      } catch (error) {
        next(error);
      }
    }
  );

  // ----------------------------------------------------------------- confirm
  router.post(
    '/api/converter/sessions/:id/confirm',
    auth.requireAuth,
    auth.requireSameOrigin,
    async (req, res, next) => {
      try {
        const { session, storage } = await store.getSession(req.params.id, req.user.id);
        if (!session) throw notFound('এই স্ক্যান সেশনটি পাওয়া যায়নি।', 'session_not_found');

        const profile = await getOrCreateProfile(client, req.user, logger);

        // Idempotent: a repeated click returns the same result, writes nothing.
        if (session.status === 'confirmed') {
          return res.json({
            ok: true,
            idempotent: true,
            storage,
            sessionId: session.id,
            applied: Array.isArray(session.applied_fields) ? session.applied_fields : [],
            profile
          });
        }

        const approved = sanitizeApproved(
          req.body && Object.keys(req.body).length > 0 ? req.body.approved : session.approved
        );
        if (Object.keys(approved).length === 0) {
          throw badRequest('সেভ করার আগে অন্তত একটি তথ্য নিশ্চিত করুন।', 'nothing_approved');
        }

        const merged = mergeApprovedProfile(profile, approved, { sessionId: session.id });
        if (merged.applied.length === 0) {
          throw badRequest('নির্বাচিত তথ্যগুলো খালি ছিল — কিছুই সেভ করা হয়নি।', 'nothing_to_save');
        }

        let { data, error } = await client
          .from('profiles')
          .update(merged.columns)
          .eq('id', req.user.id)
          .select('*')
          .single();

        if (error && /application_data/i.test(error.message || '')) {
          // The JSONB column migration is not applied: save the real columns only.
          const { application_data: _ignored, ...columnsOnly } = merged.columns;
          const retry = await client.from('profiles').update(columnsOnly).eq('id', req.user.id).select('*').single();
          if (retry.error) throw new Error(retry.error.message);
          data = retry.data;
          error = null;
        }
        if (error) throw new Error(error.message);

        // Same fields, second home: the career-profile tables the customer
        // actually works with (one profile row + one row per job).
        const draftExperiences = Array.isArray(session.draft?.experiences) ? session.draft.experiences : [];
        const uploadData = await saveProfileUploadData({
          client,
          userId: req.user.id,
          data: {
            ...merged.applicationData,
            ...(draftExperiences.length ? { experiences: draftExperiences } : {})
          },
          logger
        });

        await store.updateSession(session.id, req.user.id, {
          status: 'confirmed',
          approved,
          applied_fields: merged.applied,
          applied_keys: merged.applied,
          confirmed_at: new Date().toISOString()
        });

        logger.info?.('[converter] profile updated from documents', {
          userId: req.user.id,
          sessionId: session.id,
          fields: merged.applied.length,
          storage
        });

        res.json({
          ok: true,
          idempotent: false,
          storage,
          sessionId: session.id,
          applied: merged.applied,
          skipped: merged.skipped,
          profile: data,
          uploadData
        });
      } catch (error) {
        next(error);
      }
    }
  );

  return router;
}

module.exports = { createConverterRoutes, ALLOWED_MIMES, MAX_FILES, MAX_BYTES };
