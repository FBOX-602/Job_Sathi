require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const {
  isDriveConfigured,
  ensureClientFolders,
  uploadBufferToDrive,
  replaceDriveFile,
  getDriveFileStream,
  deleteDriveFile
} = require('./lib/driveStorage');
const {
  isSheetsConfigured,
  appendOrderToSheet,
  fetchSheetOrderStatuses
} = require('./lib/sheetsStorage');
const { decryptSecret } = require('./lib/credentialCrypto');

const PORT = Number(process.env.PORT) || 3000;
const EXTRA_ORIGINS = [
  process.env.ALLOWED_ORIGIN,
  process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
  process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '',
  `http://localhost:${PORT}`
].filter(Boolean);
const ALLOWED_ORIGINS = new Set(EXTRA_ORIGINS.flatMap(v => v.split(',').map(s => s.trim()).filter(Boolean)));
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://swjlannnkyjmvwfzhmpp.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_hzKKEoFfQ62YCbe76gSzBA_k26k4WyT';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

const supabaseAdmin = SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false }
    })
  : null;

const DOC_RULES = {
  profile_photo: {
    maxBytes: 2 * 1024 * 1024,
    mimes: ['image/jpeg', 'image/png', 'image/webp'],
    exts: ['.jpg', '.jpeg', '.png', '.webp'],
    folder: 'photo'
  },
  educational_certificate: {
    maxBytes: 5 * 1024 * 1024,
    mimes: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
    exts: ['.jpg', '.jpeg', '.png', '.webp', '.pdf'],
    folder: 'docs'
  },
  nid_birth_certificate: {
    maxBytes: 5 * 1024 * 1024,
    mimes: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
    exts: ['.jpg', '.jpeg', '.png', '.webp', '.pdf'],
    folder: 'docs'
  },
  other_document: {
    maxBytes: 5 * 1024 * 1024,
    mimes: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
    exts: ['.jpg', '.jpeg', '.png', '.webp', '.pdf'],
    folder: 'docs'
  }
};

function matchesMagicBytes(mime, buffer) {
  if (!buffer || buffer.length < 4) return false;
  if (mime === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mime === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (mime === 'image/webp') {
    return buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (mime === 'application/pdf') {
    return buffer.subarray(0, 4).toString('ascii') === '%PDF';
  }
  return false;
}

function validateUploadedFile(docType, file, resolvedRule = null) {
  const rule = resolvedRule || DOC_RULES[docType];
  if (!rule) return 'Invalid document type.';
  if (!file) return 'No file uploaded.';
  if (file.size <= 0 || file.size > rule.maxBytes) {
    return `File size must be under ${Math.round(rule.maxBytes / (1024 * 1024))} MB.`;
  }
  if (!rule.mimes.includes(file.mimetype)) {
    return `Unsupported file type (${file.mimetype}). Allowed: ${rule.mimes.join(', ')}`;
  }
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (!rule.exts.includes(ext)) {
    return `Unsupported file extension (${ext}).`;
  }
  if (!matchesMagicBytes(file.mimetype, file.buffer)) {
    return 'File content does not match the declared file type.';
  }
  return null;
}

async function resolveDocRule(docType, userId) {
  if (DOC_RULES[docType]) return DOC_RULES[docType];
  if (!supabaseAdmin || !/^[a-z0-9_]{2,64}$/.test(docType)) return null;
  const { data: slot } = await supabaseAdmin
    .from('document_slots')
    .select('*')
    .eq('slot_key', docType)
    .eq('is_active', true)
    .or(`target_user_id.is.null,target_user_id.eq.${userId}`)
    .maybeSingle();

  if (!slot) return null;
  const maxMb = Math.min(5, Math.max(1, Number(slot.max_mb || 5)));
  if (slot.accepted_kind === 'image') {
    return {
      maxBytes: maxMb * 1024 * 1024,
      mimes: ['image/jpeg', 'image/png', 'image/webp'],
      exts: ['.jpg', '.jpeg', '.png', '.webp'],
      folder: 'photo'
    };
  }
  return {
    maxBytes: maxMb * 1024 * 1024,
    mimes: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
    exts: ['.jpg', '.jpeg', '.png', '.webp', '.pdf'],
    folder: 'docs'
  };
}

const DEFAULT_DOCUMENT_SLOTS = [
  {
    slot_key: 'educational_certificate',
    title_bn: 'শিক্ষাগত সনদপত্র',
    title_en: 'Educational Certificates',
    description_bn: 'SSC, HSC বা স্নাতক সনদ/মার্কশিট আপলোড করুন।',
    description_en: 'Upload SSC, HSC, or graduation certificates and marksheets.',
    accepted_kind: 'image_pdf',
    max_mb: 5
  },
  {
    slot_key: 'nid_birth_certificate',
    title_bn: 'NID / জন্ম নিবন্ধন',
    title_en: 'NID / Birth Certificate',
    description_bn: 'জাতীয় পরিচয়পত্র বা জন্ম নিবন্ধনের স্পষ্ট কপি।',
    description_en: 'Clear copy of National ID or Birth Certificate.',
    accepted_kind: 'image_pdf',
    max_mb: 5
  },
  {
    slot_key: 'other_document',
    title_bn: 'অন্যান্য ডকুমেন্ট',
    title_en: 'Other Documents',
    description_bn: 'অভিজ্ঞতা সনদ, কোটা বা অন্যান্য সহায়ক কাগজপত্র।',
    description_en: 'Experience letters, quota papers, or supporting files.',
    accepted_kind: 'image_pdf',
    max_mb: 5
  }
];

function sanitizeFileName(name) {
  const base = path.basename(name || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.slice(0, 120) || 'document';
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }
});

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Serve pinned @supabase/supabase-js UMD bundle locally and on Vercel
app.get('/vendor/supabase.js', (req, res) => {
  try {
    const umdPath = require.resolve('@supabase/supabase-js/dist/umd/supabase.js');
    if (!fs.existsSync(umdPath)) {
      return res.status(404).send('Supabase browser bundle not found');
    }
    res.type('application/javascript; charset=utf-8');
    return res.sendFile(umdPath);
  } catch (_) {
    return res.status(404).send('Supabase browser bundle not found');
  }
});

const PUBLIC_FILES = new Set([
  '/',
  '/index.html',
  '/jobs.html',
  '/how-it-works.html',
  '/services.html',
  '/profile.html',
  '/faq.html',
  '/logo.svg',
  '/favicon.ico',
  '/style.css',
  '/script.js'
]);

app.get('/api/public-config', (req, res) => {
  res.json({
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: SUPABASE_ANON_KEY,
    backendReady: Boolean(supabaseAdmin),
    driveConfigured: isDriveConfigured()
  });
});

async function requireAuth(req, res, next) {
  if (!supabaseAdmin) {
    return res.status(503).json({
      error: 'Backend is missing SUPABASE_SERVICE_ROLE_KEY in .env.'
    });
  }
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ error: 'Missing Authorization Bearer token.' });
  }
  const token = match[1];
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data || !data.user) {
    return res.status(401).json({ error: 'Invalid or expired session token.' });
  }
  req.user = data.user;
  next();
}

async function getOrCreateProfile(user) {
  const { data: existing, error: fetchErr } = await supabaseAdmin
    .from('profiles')
    .select('*')
    .eq('id', user.id)
    .maybeSingle();

  if (fetchErr) throw new Error(fetchErr.message);
  if (existing) return existing;

  // Fallback if user signed up before trigger was installed
  const { data: allCodes } = await supabaseAdmin
    .from('profiles')
    .select('client_code')
    .order('created_at', { ascending: false })
    .limit(1);

  let nextNum = 1;
  if (allCodes && allCodes.length > 0) {
    const parsed = parseInt(String(allCodes[0].client_code).replace(/\D+/g, ''), 10);
    if (!Number.isNaN(parsed)) nextNum = parsed + 1;
  }

  const clientCode = 'CLIENT-' + String(nextNum).padStart(4, '0');
  const fullName = user.user_metadata?.full_name || user.user_metadata?.name || '';

  const { data: created, error: insertErr } = await supabaseAdmin
    .from('profiles')
    .insert({
      id: user.id,
      client_code: clientCode,
      full_name: fullName,
      email: user.email || ''
    })
    .select('*')
    .single();

  if (insertErr) throw new Error(insertErr.message);
  return created;
}

app.get('/api/me', requireAuth, async (req, res) => {
  try {
    const profile = await getOrCreateProfile(req.user);
    let { data: documents, error: docsErr } = await supabaseAdmin
      .from('client_documents')
      .select('id, doc_type, file_name, mime_type, file_size, order_id, application_id, uploaded_by, doc_category, created_at, updated_at')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false });

    if (docsErr && /order_id|application_id|uploaded_by|doc_category/i.test(docsErr.message)) {
      const retryDocs = await supabaseAdmin
        .from('client_documents')
        .select('id, doc_type, file_name, mime_type, file_size, created_at, updated_at')
        .eq('user_id', req.user.id)
        .order('created_at', { ascending: false });
      documents = retryDocs.data;
      docsErr = retryDocs.error;
    }

    if (docsErr) throw new Error(docsErr.message);

    let documentSlots = DEFAULT_DOCUMENT_SLOTS;
    const { data: slotsData, error: slotsErr } = await supabaseAdmin
      .from('document_slots')
      .select('id, slot_key, title_bn, title_en, description_bn, description_en, accepted_kind, max_mb, target_user_id, sort_order')
      .eq('is_active', true)
      .or(`target_user_id.is.null,target_user_id.eq.${req.user.id}`)
      .order('sort_order', { ascending: true })
      .order('id', { ascending: true });

    if (!slotsErr && Array.isArray(slotsData) && slotsData.length > 0) {
      documentSlots = slotsData;
    }

    res.json({
      user: {
        id: req.user.id,
        email: req.user.email
      },
      profile,
      documents: documents || [],
      documentSlots
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/profile', requireAuth, async (req, res) => {
  try {
    const profile = await getOrCreateProfile(req.user);
    const b = req.body || {};

    const payload = {
      full_name: String(b.full_name ?? profile.full_name ?? '').trim().slice(0, 140),
      mobile_number: String(b.mobile_number ?? profile.mobile_number ?? '').trim().slice(0, 32),
      date_of_birth: b.date_of_birth ? String(b.date_of_birth).slice(0, 10) : null,
      nid_number: String(b.nid_number ?? profile.nid_number ?? '').trim().slice(0, 60),
      gender: String(b.gender ?? profile.gender ?? '').trim().slice(0, 24),
      highest_education: String(b.highest_education ?? profile.highest_education ?? '').trim().slice(0, 60),
      district: String(b.district ?? profile.district ?? '').trim().slice(0, 80),
      ssc_result_board: String(b.ssc_result_board ?? profile.ssc_result_board ?? '').trim().slice(0, 140),
      hsc_result_board: String(b.hsc_result_board ?? profile.hsc_result_board ?? '').trim().slice(0, 140),
      graduation_details: String(b.graduation_details ?? profile.graduation_details ?? '').trim().slice(0, 200),
      full_address: String(b.full_address ?? profile.full_address ?? '').trim().slice(0, 400)
    };

    if (b.application_data && typeof b.application_data === 'object' && !Array.isArray(b.application_data)) {
      const serialized = JSON.stringify(b.application_data);
      if (serialized.length <= 65536) {
        payload.application_data = b.application_data;
      }
    }

    const { data: updated, error } = await supabaseAdmin
      .from('profiles')
      .update(payload)
      .eq('id', req.user.id)
      .select('*')
      .single();

    if (error && /application_data/i.test(error.message)) {
      delete payload.application_data;
      const retry = await supabaseAdmin
        .from('profiles')
        .update(payload)
        .eq('id', req.user.id)
        .select('*')
        .single();
      if (retry.error) throw new Error(retry.error.message);
      return res.json({ profile: retry.data });
    }

    if (error) throw new Error(error.message);
    res.json({ profile: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/documents', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!isDriveConfigured()) {
      return res.status(503).json({
        error: 'Google Drive storage is not authorized yet. Run `npm run drive-auth` on the server.'
      });
    }

    const docType = String(req.body?.doc_type || '').trim();
    const rule = await resolveDocRule(docType, req.user.id);
    const validationErr = validateUploadedFile(docType, req.file, rule);
    if (validationErr) {
      return res.status(400).json({ error: validationErr });
    }

    const profile = await getOrCreateProfile(req.user);
    const folders = await ensureClientFolders(profile, supabaseAdmin);
    const targetFolderId = rule.folder === 'photo' ? folders.photoFolderId : folders.docsFolderId;
    const cleanName = sanitizeFileName(req.file.originalname);

    // Replace existing profile photo if one already exists
    if (docType === 'profile_photo') {
      const { data: existingPhotos } = await supabaseAdmin
        .from('client_documents')
        .select('id, drive_file_id')
        .eq('user_id', req.user.id)
        .eq('doc_type', 'profile_photo');

      if (existingPhotos && existingPhotos.length > 0) {
        const oldPhoto = existingPhotos[0];
        const driveUpdated = await replaceDriveFile({
          fileId: oldPhoto.drive_file_id,
          fileName: cleanName,
          mimeType: req.file.mimetype,
          buffer: req.file.buffer
        });

        const { data: updatedDoc, error: updErr } = await supabaseAdmin
          .from('client_documents')
          .update({
            file_name: cleanName,
            mime_type: req.file.mimetype,
            file_size: Number(driveUpdated.size || req.file.size)
          })
          .eq('id', oldPhoto.id)
          .eq('user_id', req.user.id)
          .select('id, doc_type, file_name, mime_type, file_size, created_at, updated_at')
          .single();

        if (updErr) throw new Error(updErr.message);

        await supabaseAdmin
          .from('profiles')
          .update({ profile_photo_file_id: oldPhoto.drive_file_id })
          .eq('id', req.user.id);

        return res.status(200).json({ document: updatedDoc });
      }
    }

    const uploaded = await uploadBufferToDrive({
      parentFolderId: targetFolderId,
      fileName: cleanName,
      mimeType: req.file.mimetype,
      buffer: req.file.buffer
    });

    const docCategory = ['profile', 'service_request'].includes(String(req.body?.doc_category || ''))
      ? String(req.body.doc_category)
      : 'profile';
    const orderIdRef = req.body?.order_id ? String(req.body.order_id).trim().slice(0, 40) : null;
    const appIdRef = req.body?.application_id ? String(req.body.application_id).trim() : null;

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
      ...(orderIdRef ? { order_id: orderIdRef } : {}),
      ...(appIdRef ? { application_id: appIdRef } : {})
    };

    let { data: inserted, error: insErr } = await supabaseAdmin
      .from('client_documents')
      .insert(insertRow)
      .select('id, doc_type, file_name, mime_type, file_size, order_id, application_id, uploaded_by, doc_category, created_at, updated_at')
      .single();

    if (insErr && /uploaded_by|doc_category|order_id|application_id/i.test(insErr.message)) {
      delete insertRow.uploaded_by;
      delete insertRow.doc_category;
      delete insertRow.order_id;
      delete insertRow.application_id;
      const retry = await supabaseAdmin
        .from('client_documents')
        .insert(insertRow)
        .select('id, doc_type, file_name, mime_type, file_size, created_at, updated_at')
        .single();
      inserted = retry.data;
      insErr = retry.error;
    }

    if (insErr) {
      await deleteDriveFile(uploaded.id).catch(() => {});
      throw new Error(insErr.message);
    }

    if (docType === 'profile_photo') {
      await supabaseAdmin
        .from('profiles')
        .update({ profile_photo_file_id: uploaded.id })
        .eq('id', req.user.id);
    }

    res.status(201).json({ document: inserted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/documents/:id', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!isDriveConfigured()) {
      return res.status(503).json({ error: 'Google Drive storage is not authorized yet.' });
    }

    const docId = req.params.id;
    const { data: existing, error: findErr } = await supabaseAdmin
      .from('client_documents')
      .select('*')
      .eq('id', docId)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (findErr) throw new Error(findErr.message);
    if (!existing) return res.status(404).json({ error: 'Document not found.' });

    const rule = await resolveDocRule(existing.doc_type, req.user.id);
    const validationErr = validateUploadedFile(existing.doc_type, req.file, rule);
    if (validationErr) {
      return res.status(400).json({ error: validationErr });
    }

    const cleanName = sanitizeFileName(req.file.originalname);
    const updatedDrive = await replaceDriveFile({
      fileId: existing.drive_file_id,
      fileName: cleanName,
      mimeType: req.file.mimetype,
      buffer: req.file.buffer
    });

    const { data: updatedDoc, error: updErr } = await supabaseAdmin
      .from('client_documents')
      .update({
        file_name: cleanName,
        mime_type: req.file.mimetype,
        file_size: Number(updatedDrive.size || req.file.size)
      })
      .eq('id', existing.id)
      .eq('user_id', req.user.id)
      .select('id, doc_type, file_name, mime_type, file_size, created_at, updated_at')
      .single();

    if (updErr) throw new Error(updErr.message);
    res.json({ document: updatedDoc });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/documents/:id/file', requireAuth, async (req, res) => {
  try {
    const { data: doc, error } = await supabaseAdmin
      .from('client_documents')
      .select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!doc) return res.status(404).json({ error: 'Document not found.' });

    const { stream } = await getDriveFileStream(doc.drive_file_id);
    const inline = req.query.inline === '1';
    const safeName = sanitizeFileName(doc.file_name);

    res.setHeader('Content-Type', doc.mime_type);
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`);
    res.setHeader('Cache-Control', 'private, no-store');

    stream.on('error', () => {
      if (!res.headersSent) res.status(502).end('Failed to read file from Drive');
    });
    stream.pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/documents/:id', requireAuth, async (req, res) => {
  try {
    const { data: doc, error: findErr } = await supabaseAdmin
      .from('client_documents')
      .select('*')
      .eq('id', req.params.id)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (findErr) throw new Error(findErr.message);
    if (!doc) return res.status(404).json({ error: 'Document not found.' });

    await deleteDriveFile(doc.drive_file_id);

    const { error: delErr } = await supabaseAdmin
      .from('client_documents')
      .delete()
      .eq('id', doc.id)
      .eq('user_id', req.user.id);

    if (delErr) throw new Error(delErr.message);

    if (doc.doc_type === 'profile_photo') {
      await supabaseAdmin
        .from('profiles')
        .update({ profile_photo_file_id: null })
        .eq('id', req.user.id);
    }

    res.json({ deleted: true, id: doc.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function makeAppCode(idx = 0) {
  const yr = new Date().getFullYear();
  const rnd = Math.floor(1000 + Math.random() * 9000);
  const ts = String(Date.now()).slice(-4);
  return `APP-${yr}-${ts}${rnd}${idx > 0 ? '-' + (idx + 1) : ''}`;
}

function summarizeApplications(apps = []) {
  const total = apps.length;
  const completed = apps.filter(a => a.status === 'Completed').length;
  const processingStatuses = new Set([
    'Information Verification',
    'Documents Under Review',
    'Application Processing',
    'Application Submitted',
    'Credentials / Confirmation Ready',
    'On Hold',
    'Action Required'
  ]);
  const processing = apps.filter(a => processingStatuses.has(a.status)).length;
  const pending = apps.filter(a => a.status === 'Order Received').length;
  const rejected = apps.filter(a => ['Rejected / Unable to Process', 'Cancelled'].includes(a.status)).length;
  const activeTotal = Math.max(0, total - rejected);
  const progressPct = activeTotal > 0 ? Math.round((completed / activeTotal) * 100) : (completed > 0 ? 100 : 0);
  return { total, completed, processing, pending, rejected, progressPct };
}

async function logSheetSync(orderId, direction, status, errorMessage = '', details = {}) {
  if (!supabaseAdmin || !orderId) return;
  try {
    await supabaseAdmin.from('google_sheets_sync_logs').insert({
      order_id: orderId,
      direction,
      status,
      error_message: String(errorMessage || '').slice(0, 500),
      details
    });
  } catch (_) {}
}

async function resolveOrderItemsAndTotal(orderType, b, clientItems, fallbackAmount) {
  if (orderType === 'digital_service') {
    const srvId = Number(b.serviceId || 0);
    if (!Number.isInteger(srvId) || srvId <= 0 || !supabaseAdmin) {
      return { verifiedAmount: Math.round(fallbackAmount), verifiedItems: clientItems, serviceRow: null };
    }
    const { data: srv, error } = await supabaseAdmin
      .from('service_packages')
      .select('*')
      .eq('id', srvId)
      .eq('is_active', true)
      .maybeSingle();

    if (error || !srv) {
      throw new Error('Selected service package is unavailable.');
    }
    if (srv.is_available === false) {
      throw new Error('This service is temporarily unavailable.');
    }
    const price = Math.max(0, Math.round(Number(srv.price || 0)));
    if (price <= 0) throw new Error('Invalid service price.');
    const item = {
      id: srv.id,
      type: 'service',
      title: srv.title,
      titleEn: srv.title_en || srv.title,
      org: srv.tier || 'Digital Service',
      orgEn: srv.tier_en || srv.tier || 'Digital Service',
      fee: price
    };
    return { verifiedAmount: price, verifiedItems: [item], serviceRow: srv };
  }

  // Job Bundle / Cart order: validate item fees from job_circulars DB when IDs match
  if (!Array.isArray(clientItems) || clientItems.length === 0) {
    return { verifiedAmount: Math.round(fallbackAmount), verifiedItems: [], serviceRow: null };
  }

  const numericIds = clientItems.map(i => Number(i.id)).filter(n => Number.isInteger(n) && n > 0);
  const dbMap = new Map();
  if (supabaseAdmin && numericIds.length > 0) {
    const { data: dbJobs } = await supabaseAdmin
      .from('job_circulars')
      .select('id, title, title_en, org, org_en, fee, official_url, deadline')
      .in('id', numericIds);
    (dbJobs || []).forEach(j => dbMap.set(Number(j.id), j));
  }

  let computedTotal = 0;
  const normalizedItems = clientItems.map(it => {
    const dbJob = dbMap.get(Number(it.id));
    const dbFee = dbJob ? Math.round(Number(dbJob.fee || 0)) : 0;
    const fee = dbJob ? (dbFee > 0 ? dbFee : 99) : Math.max(1, Math.round(Number(it.fee || 99)));
    computedTotal += fee;
    return {
      id: dbJob ? Number(dbJob.id) : (it.id ?? null),
      type: 'job_application',
      title: dbJob ? dbJob.title : String(it.title || 'Job Application').slice(0, 180),
      titleEn: dbJob ? (dbJob.title_en || dbJob.title) : String(it.titleEn || it.title || 'Job Application').slice(0, 180),
      org: dbJob ? dbJob.org : String(it.org || '').slice(0, 160),
      orgEn: dbJob ? (dbJob.org_en || dbJob.org) : String(it.orgEn || it.org || '').slice(0, 160),
      portalUrl: dbJob ? (dbJob.official_url || '') : '',
      deadline: dbJob ? (dbJob.deadline || '') : '',
      fee
    };
  });

  const finalAmount = computedTotal > 0 ? computedTotal : Math.round(fallbackAmount);
  return { verifiedAmount: finalAmount, verifiedItems: normalizedItems, serviceRow: null };
}

async function resolvePromoDiscount(rawCode, subtotal) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) {
    return { promo: null, discountAmount: 0, finalAmount: subtotal };
  }
  if (!supabaseAdmin) {
    throw new Error('Promo validation requires database connection.');
  }
  const { data: promos, error } = await supabaseAdmin
    .from('promo_codes')
    .select('*')
    .ilike('code', code)
    .limit(5);

  if (error) {
    if (/promo_codes|relation|does not exist/i.test(error.message)) {
      throw new Error('প্রোমো কোড সিস্টেম এখনো ডাটাবেসে চালু হয়নি।');
    }
    throw new Error(error.message);
  }

  const promo = (promos || []).find(p => String(p.code || '').trim().toUpperCase() === code);
  if (!promo) {
    throw new Error('প্রোমো কোডটি সঠিক নয়।');
  }
  if (promo.is_active === false) {
    throw new Error('এই প্রোমো কোডটি বর্তমানে বন্ধ রয়েছে।');
  }
  if (promo.expires_at && new Date(promo.expires_at).getTime() <= Date.now()) {
    throw new Error('এই প্রোমো কোডটির মেয়াদ শেষ হয়ে গেছে।');
  }
  if (promo.usage_limit !== null && promo.usage_limit !== undefined && Number(promo.used_count || 0) >= Number(promo.usage_limit)) {
    throw new Error('এই প্রোমো কোডটির ব্যবহার সীমা শেষ হয়ে গেছে।');
  }
  const minAmt = Number(promo.min_order_amount || 0);
  if (subtotal < minAmt) {
    throw new Error(`এই কোডের জন্য ন্যূনতম অর্ডার ৳${minAmt} হতে হবে।`);
  }

  let discount = 0;
  if (promo.discount_type === 'percent') {
    const pct = Math.min(100, Math.max(1, Number(promo.discount_value || 0)));
    discount = Math.round((subtotal * pct) / 100);
    if (promo.max_discount && Number(promo.max_discount) > 0) {
      discount = Math.min(discount, Number(promo.max_discount));
    }
  } else {
    discount = Math.max(0, Math.round(Number(promo.discount_value || 0)));
  }

  // Ensure payment gateway minimum of ৳1 remains when subtotal > 1 so TrxID payment stays valid
  if (subtotal > 1) {
    discount = Math.min(discount, subtotal - 1);
  } else {
    discount = 0;
  }

  const finalAmount = Math.max(1, subtotal - discount);
  return {
    promo,
    discountAmount: discount,
    finalAmount
  };
}

app.post('/api/promo/validate', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const b = req.body || {};
    const code = String(b.code || '').trim().toUpperCase();
    if (!code) {
      return res.status(400).json({ valid: false, error: 'অনুগ্রহ করে একটি প্রোমো কোড লিখুন।' });
    }

    let subtotal = Math.max(0, Math.round(Number(b.amount || 0)));
    if (b.orderType || (Array.isArray(b.items) && b.items.length > 0)) {
      const resolved = await resolveOrderItemsAndTotal(
        b.orderType === 'digital_service' ? 'digital_service' : 'job_bundle',
        b,
        Array.isArray(b.items) ? b.items : [],
        subtotal
      ).catch(() => null);
      if (resolved && resolved.verifiedAmount > 0) {
        subtotal = resolved.verifiedAmount;
      }
    }

    if (subtotal <= 0) {
      return res.status(400).json({ valid: false, error: 'অর্ডার পরিমাণ সঠিক নয়।' });
    }

    const { promo, discountAmount, finalAmount } = await resolvePromoDiscount(code, subtotal);
    return res.json({
      valid: true,
      code: promo.code,
      description: promo.description || '',
      discountType: promo.discount_type,
      discountValue: promo.discount_value,
      originalAmount: subtotal,
      discountAmount,
      finalAmount
    });
  } catch (err) {
    return res.status(400).json({ valid: false, error: err.message });
  }
});

app.post('/api/orders', async (req, res) => {
  try {
    const b = req.body || {};
    const orderId = String(b.orderId || '').trim().slice(0, 40);
    const name = String(b.name || '').trim().slice(0, 140);
    const phone = String(b.phone || '').trim().slice(0, 32);
    const email = String(b.email || '').trim().slice(0, 160);
    const method = String(b.method || '').trim();
    const trxId = String(b.trxId || '').trim().slice(0, 80);
    const rawAmount = Number(b.amount || 0);
    const rawItems = Array.isArray(b.items) ? b.items : [];
    const orderType = b.orderType === 'digital_service' ? 'digital_service' : 'job_bundle';
    const serviceReqData =
      b.serviceRequestData && typeof b.serviceRequestData === 'object' && !Array.isArray(b.serviceRequestData)
        ? b.serviceRequestData
        : {};

    if (!orderId || !name || !phone || !email || !trxId || (!Number.isFinite(rawAmount) && orderType !== 'digital_service')) {
      return res.status(400).json({ error: 'All payment submission fields are required.' });
    }
    if (!['bKash', 'Nagad', 'Rocket'].includes(method)) {
      return res.status(400).json({ error: 'Invalid payment method. Choose bKash, Nagad, or Rocket.' });
    }

    if (supabaseAdmin) {
      const { data: dupTrx } = await supabaseAdmin
        .from('payment_orders')
        .select('order_id, payment_status')
        .ilike('trx_id', trxId)
        .neq('order_id', orderId)
        .neq('payment_status', 'Rejected')
        .maybeSingle();

      if (dupTrx) {
        return res.status(409).json({
          error: `এই Transaction ID (${trxId}) ইতিমধ্যেই অর্ডার ${dupTrx.order_id}-এ ব্যবহৃত হয়েছে।`
        });
      }
    }

    const { verifiedAmount, verifiedItems, serviceRow } = await resolveOrderItemsAndTotal(
      orderType,
      b,
      rawItems,
      rawAmount
    );

    if (!Number.isFinite(verifiedAmount) || verifiedAmount <= 0) {
      return res.status(400).json({ error: 'Invalid payable amount.' });
    }

    const requestedPromo = String(b.promoCode || '').trim().toUpperCase();
    let appliedPromo = null;
    let discountAmount = 0;
    let finalPayableAmount = verifiedAmount;
    if (requestedPromo) {
      try {
        const promoRes = await resolvePromoDiscount(requestedPromo, verifiedAmount);
        appliedPromo = promoRes.promo;
        discountAmount = promoRes.discountAmount;
        finalPayableAmount = promoRes.finalAmount;
      } catch (pErr) {
        return res.status(400).json({ error: pErr.message });
      }
    }

    let userId = null;
    let clientCode = '';
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && supabaseAdmin) {
      const { data } = await supabaseAdmin.auth.getUser(match[1]);
      if (data?.user) {
        userId = data.user.id;
        const prof = await getOrCreateProfile(data.user).catch(() => null);
        if (prof?.client_code) clientCode = prof.client_code;
      }
    }

    const baseRecord = {
      order_id: orderId,
      user_id: userId,
      client_code: clientCode,
      customer_name: name,
      phone_number: phone,
      email,
      payment_method: method,
      trx_id: trxId,
      amount: finalPayableAmount,
      items: verifiedItems,
      payment_status: 'Pending',
      work_status: 'Pending',
      admin_notes: ''
    };

    const extendedRecord = {
      ...baseRecord,
      order_type: orderType,
      service_id: serviceRow ? Number(serviceRow.id) : null,
      service_request_data: serviceReqData,
      promo_code: appliedPromo ? appliedPromo.code : '',
      original_amount: verifiedAmount,
      discount_amount: discountAmount,
      sheet_sync_status: 'pending'
    };

    let savedInDb = false;
    let dbError = null;
    if (supabaseAdmin) {
      let { error: insErr } = await supabaseAdmin
        .from('payment_orders')
        .upsert(extendedRecord, { onConflict: 'order_id' });

      if (insErr && /order_type|service_id|service_request_data|sheet_sync_status|promo_code|original_amount|discount_amount/i.test(insErr.message)) {
        const fallbackExtended = { ...baseRecord, order_type: orderType, service_id: serviceRow ? Number(serviceRow.id) : null, service_request_data: serviceReqData, sheet_sync_status: 'pending' };
        let retry = await supabaseAdmin
          .from('payment_orders')
          .upsert(fallbackExtended, { onConflict: 'order_id' });
        if (retry.error && /order_type|service_id|service_request_data|sheet_sync_status/i.test(retry.error.message)) {
          retry = await supabaseAdmin
            .from('payment_orders')
            .upsert(baseRecord, { onConflict: 'order_id' });
        }
        insErr = retry.error;
      }

      if (insErr) dbError = insErr.message;
      else savedInDb = true;

      if (savedInDb && appliedPromo) {
        try {
          await supabaseAdmin
            .from('promo_codes')
            .update({ used_count: Number(appliedPromo.used_count || 0) + 1 })
            .eq('id', appliedPromo.id);
        } catch (_) {}
      }

      // Auto-create independent job_applications / request tracking rows + initial history + notification
      if (savedInDb && verifiedItems.length > 0) {
        try {
          const { count: existingAppsCount } = await supabaseAdmin
            .from('job_applications')
            .select('id', { count: 'exact', head: true })
            .eq('order_id', orderId);

          if (!existingAppsCount) {
            for (let idx = 0; idx < verifiedItems.length; idx += 1) {
              const it = verifiedItems[idx];
              const appCode = makeAppCode(idx);
              const { data: createdApp } = await supabaseAdmin
                .from('job_applications')
                .insert({
                  app_code: appCode,
                  order_id: orderId,
                  user_id: userId,
                  client_code: clientCode,
                  circular_id: it.type === 'job_application' && Number.isInteger(Number(it.id)) ? Number(it.id) : null,
                  job_title: it.title || 'Application / Service',
                  job_title_en: it.titleEn || it.title || 'Application / Service',
                  organization_name: it.org || '',
                  organization_name_en: it.orgEn || it.org || '',
                  portal_url: it.portalUrl || '',
                  deadline: it.deadline || '',
                  fee: Number(it.fee || 0),
                  status: 'Order Received'
                })
                .select('*')
                .single();

              if (createdApp) {
                await supabaseAdmin.from('application_status_history').insert({
                  application_id: createdApp.id,
                  user_id: userId,
                  old_status: '',
                  new_status: 'Order Received',
                  note: 'অর্ডার গ্রহণ করা হয়েছে। পেমেন্ট যাচাই চলছে।',
                  is_customer_visible: true,
                  changed_by: 'system'
                });
              }
            }
          }

          if (userId) {
            await supabaseAdmin.from('notifications').insert({
              user_id: userId,
              order_id: orderId,
              title: `নতুন অর্ডার (${orderId}) গৃহীত`,
              message: `${verifiedItems.length}টি আইটেমসহ আপনার ৳${finalPayableAmount} পেমেন্ট তথ্য জমা হয়েছে${appliedPromo ? ` (প্রোমো ${appliedPromo.code}: -৳${discountAmount})` : ''}। যাচাই সম্পন্ন হলে কাজ শুরু হবে।`
            });
          }
        } catch (_) {}
      }
    }

    let syncedToSheet = false;
    let sheetError = null;
    if (isSheetsConfigured()) {
      try {
        const sheetRecord = appliedPromo
          ? {
              ...baseRecord,
              items: [
                ...verifiedItems,
                { title: `Promo (${appliedPromo.code})`, fee: -discountAmount }
              ]
            }
          : baseRecord;
        await appendOrderToSheet(sheetRecord);
        syncedToSheet = true;
        if (supabaseAdmin && savedInDb) {
          try {
            await supabaseAdmin
              .from('payment_orders')
              .update({ sheet_sync_status: 'synced', sheet_synced_at: new Date().toISOString() })
              .eq('order_id', orderId);
          } catch (_) {}
          await logSheetSync(orderId, 'to_sheet', 'success');
        }
      } catch (err) {
        sheetError = err.message;
        if (supabaseAdmin && savedInDb) {
          try {
            await supabaseAdmin
              .from('payment_orders')
              .update({ sheet_sync_status: 'failed' })
              .eq('order_id', orderId);
          } catch (_) {}
          await logSheetSync(orderId, 'to_sheet', 'failed', sheetError);
        }
      }
    }

    res.status(201).json({
      order: extendedRecord,
      savedInDb,
      syncedToSheet,
      dbError,
      sheetError
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/orders', requireAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const { data: orders, error } = await supabaseAdmin
      .from('payment_orders')
      .select('*')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false });

    if (error) {
      return res.json({ orders: [], dbError: error.message });
    }

    let sheetMap = {};
    try {
      sheetMap = await fetchSheetOrderStatuses();
    } catch (_) {}

    const syncedOrders = [];
    for (const ord of (orders || [])) {
      const live = sheetMap[ord.order_id];
      const canPullFromSheet =
        live &&
        ord.sheet_sync_status !== 'failed' &&
        (live.payment_status !== 'Pending' || live.work_status !== 'Pending' || Boolean(live.admin_notes)) &&
        (live.payment_status !== ord.payment_status ||
          live.work_status !== ord.work_status ||
          live.admin_notes !== ord.admin_notes);

      if (canPullFromSheet) {
        const { data: updated } = await supabaseAdmin
          .from('payment_orders')
          .update({
            payment_status: live.payment_status,
            work_status: live.work_status,
            admin_notes: live.admin_notes
          })
          .eq('id', ord.id)
          .eq('user_id', req.user.id)
          .select('*')
          .single();
        syncedOrders.push(updated || { ...ord, ...live });
      } else {
        syncedOrders.push(ord);
      }
    }

    // Attach individual job_applications, visible timelines, and sanitized delivery metadata (never encrypted secrets)
    const orderIds = syncedOrders.map(o => o.order_id).filter(Boolean);
    let appsByOrder = new Map();
    let reviewsByOrder = new Set();

    if (orderIds.length > 0) {
      try {
        const [appsRes, histRes, delivRes, revRes] = await Promise.all([
          supabaseAdmin
            .from('job_applications')
            .select('*')
            .eq('user_id', req.user.id)
            .in('order_id', orderIds)
            .order('created_at', { ascending: true }),
          supabaseAdmin
            .from('application_status_history')
            .select('id, application_id, old_status, new_status, note, changed_by, created_at')
            .eq('user_id', req.user.id)
            .eq('is_customer_visible', true)
            .order('created_at', { ascending: true }),
          supabaseAdmin
            .from('application_deliveries')
            .select('id, application_id, order_id, final_status, portal_url, app_user_id, has_pin, has_password, tracking_number, payment_ref, submitted_date, instructions, confirmation_doc_id, extra_info, delivered_at')
            .eq('user_id', req.user.id)
            .in('order_id', orderIds),
          supabaseAdmin
            .from('service_reviews')
            .select('order_id')
            .eq('user_id', req.user.id)
            .in('order_id', orderIds)
        ]);

        const histMap = new Map();
        (histRes.data || []).forEach(h => {
          const arr = histMap.get(h.application_id) || [];
          arr.push(h);
          histMap.set(h.application_id, arr);
        });

        const delivMap = new Map();
        (delivRes.data || []).forEach(d => {
          delivMap.set(d.application_id, d);
        });

        (revRes.data || []).forEach(r => reviewsByOrder.add(r.order_id));

        (appsRes.data || []).forEach(app => {
          const enriched = {
            ...app,
            history: histMap.get(app.id) || [],
            delivery: delivMap.get(app.id) || null
          };
          const arr = appsByOrder.get(app.order_id) || [];
          arr.push(enriched);
          appsByOrder.set(app.order_id, arr);
        });
      } catch (_) {}
    }

    const finalOrders = syncedOrders.map(ord => {
      const apps = appsByOrder.get(ord.order_id) || [];
      return {
        ...ord,
        applications: apps,
        progress: summarizeApplications(apps),
        hasReview: reviewsByOrder.has(ord.order_id)
      };
    });

    res.json({ orders: finalOrders });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/applications/:id/credentials', requireAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const appId = String(req.params.id || '').trim();
    const { data: deliv, error } = await supabaseAdmin
      .from('application_deliveries')
      .select('*')
      .eq('application_id', appId)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!deliv) return res.status(404).json({ error: 'Delivery credentials not found.' });

    const pin = deliv.pin_encrypted ? decryptSecret(deliv.pin_encrypted) : '';
    const password = deliv.password_encrypted ? decryptSecret(deliv.password_encrypted) : '';

    res.json({
      application_id: deliv.application_id,
      portal_url: deliv.portal_url || '',
      app_user_id: deliv.app_user_id || '',
      pin,
      password,
      tracking_number: deliv.tracking_number || '',
      payment_ref: deliv.payment_ref || '',
      submitted_date: deliv.submitted_date || null,
      instructions: deliv.instructions || '',
      extra_info: deliv.extra_info || '',
      confirmation_doc_id: deliv.confirmation_doc_id || null,
      delivered_at: deliv.delivered_at
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/dashboard-summary', requireAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const [ordersRes, appsRes, notifRes] = await Promise.all([
      supabaseAdmin.from('payment_orders').select('order_id, payment_status, work_status, created_at').eq('user_id', req.user.id),
      supabaseAdmin.from('job_applications').select('id, status').eq('user_id', req.user.id),
      supabaseAdmin.from('notifications').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(25)
    ]);

    const orders = ordersRes.data || [];
    const apps = appsRes.data || [];
    const notifications = notifRes.data || [];

    const pendingOrders = orders.filter(o => ['Pending', 'Awaiting Payment', 'Order Received'].includes(o.work_status || 'Pending')).length;
    const completedOrders = orders.filter(o => o.work_status === 'Completed').length;
    const processingOrders = orders.filter(o =>
      ['In Progress', 'Processing', 'Under Review', 'Payment Confirmed', 'Waiting for Customer'].includes(o.work_status)
    ).length;

    res.json({
      totalOrders: orders.length,
      pendingOrders,
      processingOrders,
      completedOrders,
      appSummary: summarizeApplications(apps),
      unreadNotifications: notifications.filter(n => !n.is_read).length,
      notifications
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/notifications/:id/read', requireAuth, async (req, res) => {
  try {
    const notifId = String(req.params.id || '').trim();
    if (notifId === 'all') {
      const { error } = await supabaseAdmin
        .from('notifications')
        .update({ is_read: true })
        .eq('user_id', req.user.id)
        .eq('is_read', false);
      if (error) throw new Error(error.message);
      return res.json({ updated: 'all' });
    }
    const { data, error } = await supabaseAdmin
      .from('notifications')
      .update({ is_read: true })
      .eq('id', notifId)
      .eq('user_id', req.user.id)
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    res.json({ notification: data });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/reviews', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!supabaseAdmin) return res.json({ reviews: [] });
  try {
    const { data, error } = await supabaseAdmin
      .from('service_reviews')
      .select('id, order_id, service_id, customer_name, rating, comment, admin_reply, created_at')
      .eq('is_approved', true)
      .order('created_at', { ascending: false })
      .limit(20);
    if (error) return res.json({ reviews: [] });
    res.json({ reviews: data || [] });
  } catch (_) {
    res.json({ reviews: [] });
  }
});

app.post('/api/reviews', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const orderId = String(b.orderId || '').trim();
    const rating = Math.round(Number(b.rating || 0));
    const comment = String(b.comment || '').trim().slice(0, 600);
    if (!orderId || rating < 1 || rating > 5 || !comment) {
      return res.status(400).json({ error: 'অর্ডার আইডি, রেটিং (১-৫) এবং মতামত লিখুন।' });
    }

    const { data: ord, error: ordErr } = await supabaseAdmin
      .from('payment_orders')
      .select('order_id, user_id, service_id, customer_name, work_status')
      .eq('order_id', orderId)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (ordErr) throw new Error(ordErr.message);
    if (!ord) return res.status(404).json({ error: 'Order not found.' });
    if (ord.work_status !== 'Completed') {
      return res.status(400).json({ error: 'শুধুমাত্র সম্পন্ন (Completed) অর্ডারের জন্য রিভিউ দেওয়া যাবে।' });
    }

    const { data: created, error } = await supabaseAdmin
      .from('service_reviews')
      .insert({
        order_id: ord.order_id,
        user_id: req.user.id,
        service_id: ord.service_id || null,
        customer_name: ord.customer_name || 'Verified Customer',
        rating,
        comment,
        is_approved: true
      })
      .select('id, order_id, service_id, customer_name, rating, comment, admin_reply, created_at')
      .single();

    if (error) {
      if (/duplicate|unique/i.test(error.message)) {
        return res.status(409).json({ error: 'এই অর্ডারের জন্য আপনি ইতিমধ্যেই রিভিউ দিয়েছেন।' });
      }
      throw new Error(error.message);
    }
    res.status(201).json({ review: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

function mapDbJobToFrontend(row) {
  const jobDesignation = row.title || '';
  const jobDesignationEn = row.title_en || jobDesignation;
  const ministryCompanyName = row.ministry || row.org || '';
  const ministryCompanyNameEn = row.ministry_en || row.org_en || ministryCompanyName;
  const applyStartDate = row.start_date || '';
  const applyStartDateEn = row.start_en || applyStartDate;
  const applyEndDate = row.end_date || row.deadline || '';
  const applyEndDateEn = row.end_en || row.deadline_en || applyEndDate;
  const shortFallback = ministryCompanyName ? ministryCompanyName.slice(0, 8) : 'GOV';
  const shortEnFallback = ministryCompanyNameEn ? ministryCompanyNameEn.slice(0, 8) : 'GOV';

  return {
    id: Number(row.id),
    // 5 Simplified Public Fields (shown on Job Card)
    jobDesignation,
    jobDesignationEn,
    ministryCompanyName,
    ministryCompanyNameEn,
    jobId: String(row.id),
    applyStartDate,
    applyStartDateEn,
    applyEndDate,
    applyEndDateEn,
    // Backward-compatible aliases (no official_url / ministryApplicationLink exposed!)
    title: jobDesignation,
    titleEn: jobDesignationEn,
    org: ministryCompanyName,
    orgEn: ministryCompanyNameEn,
    short: row.short_name || shortFallback,
    shortEn: row.short_en || shortEnFallback,
    category: row.category || 'admin',
    start: applyStartDate,
    startEn: applyStartDateEn,
    end: applyEndDate,
    endEn: applyEndDateEn,
    deadline: applyEndDate,
    deadlineEn: applyEndDateEn,
    status: row.status || 'open',
    fee: Number(row.fee ?? 99) || 99,
    isActive: row.is_active !== false
  };
}

function mapDbServiceToFrontend(row) {
  return {
    id: Number(row.id),
    tier: row.tier || '',
    tierEn: row.tier_en || row.tier || '',
    badge: row.badge || '',
    badgeEn: row.badge_en || row.badge || '',
    title: row.title || '',
    titleEn: row.title_en || row.title || '',
    description: row.description || '',
    descriptionEn: row.description_en || row.description || '',
    price: Number(row.price ?? 99),
    unit: row.unit || '/ প্রতি আবেদন',
    unitEn: row.unit_en || row.unit || '/ application',
    features: Array.isArray(row.features) ? row.features : [],
    featuresEn: Array.isArray(row.features_en) ? row.features_en : [],
    ctaText: row.cta_text || 'সার্ভিস নিন ↗',
    ctaTextEn: row.cta_text_en || row.cta_text || 'Choose Service ↗',
    btnStyle: ['outline', 'light', 'primary'].includes(row.btn_style) ? row.btn_style : 'outline',
    isFeatured: Boolean(row.is_featured),
    sortOrder: Number(row.sort_order ?? 10),
    isActive: row.is_active !== false,
    category: row.category === 'govt_job' ? 'govt_jobs' : (row.category || 'govt_jobs'),
    deliveryTime: row.delivery_time || '২৪–৪৮ ঘণ্টা',
    deliveryTimeEn: row.delivery_time_en || '24–48 Hours',
    instructionsBn: row.instructions_bn || '',
    instructionsEn: row.instructions_en || '',
    requiredFields: Array.isArray(row.required_fields) ? row.required_fields : [],
    requiredDocs: Array.isArray(row.required_docs) ? row.required_docs : [],
    isAvailable: row.is_available !== false
  };
}

app.get('/api/jobs', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!supabaseAdmin) {
    return res.json({ jobs: null });
  }
  try {
    const { data, error } = await supabaseAdmin
      .from('job_circulars')
      .select('*')
      .eq('is_active', true)
      .order('id', { ascending: true });

    if (error) {
      return res.json({ jobs: null, error: error.message });
    }
    return res.json({ jobs: (data || []).map(mapDbJobToFrontend) });
  } catch (err) {
    return res.json({ jobs: null, error: err.message });
  }
});

app.get('/api/services', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!supabaseAdmin) {
    return res.json({ services: null });
  }
  try {
    const { data, error } = await supabaseAdmin
      .from('service_packages')
      .select('*')
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
      .order('id', { ascending: true });

    if (error) {
      return res.json({ services: null, error: error.message });
    }
    return res.json({ services: (data || []).map(mapDbServiceToFrontend) });
  } catch (err) {
    return res.json({ services: null, error: err.message });
  }
});

// Serve strictly allowlisted static frontend pages from public/ (never .env, server code, or migrations)
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const reqPath = req.path === '/' ? '/index.html' : req.path;
  if (!PUBLIC_FILES.has(reqPath)) {
    return res.status(404).send('Not found');
  }
  const rel = reqPath === '/favicon.ico' ? 'logo.svg' : reqPath.slice(1);
  const candidates = [
    path.join(__dirname, 'public', rel),
    path.join(process.cwd(), 'public', rel)
  ];
  const found = candidates.find(p => fs.existsSync(p));
  if (!found) {
    return res.status(404).send('Static asset not found');
  }
  if (reqPath === '/favicon.ico') res.type('image/svg+xml');
  return res.sendFile(found);
});

app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: 'Uploaded file exceeds the 5 MB limit.' });
  }
  res.status(500).json({ error: err?.message || 'Unexpected server error' });
});

if (require.main === module && !process.env.VERCEL) {
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`Job Sathi server running at http://localhost:${PORT}`);
  });
}

module.exports = app;
