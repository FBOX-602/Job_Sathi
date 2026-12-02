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
    const { data: documents, error: docsErr } = await supabaseAdmin
      .from('client_documents')
      .select('id, doc_type, file_name, mime_type, file_size, created_at, updated_at')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false });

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

    const { data: inserted, error: insErr } = await supabaseAdmin
      .from('client_documents')
      .insert({
        user_id: req.user.id,
        client_code: profile.client_code,
        doc_type: docType,
        file_name: cleanName,
        mime_type: req.file.mimetype,
        file_size: Number(uploaded.size || req.file.size),
        drive_file_id: uploaded.id,
        drive_folder_id: targetFolderId
      })
      .select('id, doc_type, file_name, mime_type, file_size, created_at, updated_at')
      .single();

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

app.post('/api/orders', async (req, res) => {
  try {
    const b = req.body || {};
    const orderId = String(b.orderId || '').trim().slice(0, 40);
    const name = String(b.name || '').trim().slice(0, 140);
    const phone = String(b.phone || '').trim().slice(0, 32);
    const email = String(b.email || '').trim().slice(0, 160);
    const method = String(b.method || '').trim();
    const trxId = String(b.trxId || '').trim().slice(0, 80);
    const amount = Number(b.amount || 0);
    const items = Array.isArray(b.items) ? b.items : [];

    if (!orderId || !name || !phone || !email || !trxId || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'All payment submission fields are required.' });
    }
    if (!['bKash', 'Nagad', 'Rocket'].includes(method)) {
      return res.status(400).json({ error: 'Invalid payment method. Choose bKash, Nagad, or Rocket.' });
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

    const orderRecord = {
      order_id: orderId,
      user_id: userId,
      client_code: clientCode,
      customer_name: name,
      phone_number: phone,
      email,
      payment_method: method,
      trx_id: trxId,
      amount: Math.round(amount),
      items,
      payment_status: 'Pending',
      work_status: 'Pending',
      admin_notes: ''
    };

    let savedInDb = false;
    let dbError = null;
    if (supabaseAdmin) {
      const { error: insErr } = await supabaseAdmin
        .from('payment_orders')
        .upsert(orderRecord, { onConflict: 'order_id' });
      if (insErr) dbError = insErr.message;
      else savedInDb = true;
    }

    let syncedToSheet = false;
    let sheetError = null;
    if (isSheetsConfigured()) {
      try {
        await appendOrderToSheet(orderRecord);
        syncedToSheet = true;
      } catch (err) {
        sheetError = err.message;
      }
    }

    res.status(201).json({
      order: orderRecord,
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
      if (
        live &&
        (live.payment_status !== ord.payment_status ||
          live.work_status !== ord.work_status ||
          live.admin_notes !== ord.admin_notes)
      ) {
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

    res.json({ orders: syncedOrders });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function mapDbJobToFrontend(row) {
  return {
    id: Number(row.id),
    org: row.org || '',
    orgEn: row.org_en || row.org || '',
    short: row.short_name || '',
    shortEn: row.short_en || row.short_name || '',
    title: row.title || '',
    titleEn: row.title_en || row.title || '',
    ministry: row.ministry || '',
    ministryEn: row.ministry_en || row.ministry || '',
    category: row.category || 'admin',
    vacancies: row.vacancies || '',
    vacanciesEn: row.vacancies_en || row.vacancies || '',
    grade: row.grade || '',
    gradeEn: row.grade_en || row.grade || '',
    salary: row.salary || '',
    salaryEn: row.salary_en || row.salary || '',
    start: row.start_date || '',
    startEn: row.start_en || row.start_date || '',
    end: row.end_date || '',
    endEn: row.end_en || row.end_date || '',
    deadline: row.deadline || row.end_date || '',
    deadlineEn: row.deadline_en || row.end_en || row.end_date || '',
    status: row.status === 'soon' ? 'soon' : 'open',
    fee: Number(row.fee ?? 99),
    description: row.description || '',
    descriptionEn: row.description_en || row.description || '',
    requirements: Array.isArray(row.requirements) ? row.requirements : [],
    requirementsEn: Array.isArray(row.requirements_en) ? row.requirements_en : [],
    duties: row.duties || '',
    dutiesEn: row.duties_en || row.duties || '',
    official: row.official_url || '#',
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
    isActive: row.is_active !== false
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
  const rel = reqPath.slice(1);
  const candidates = [
    path.join(__dirname, 'public', rel),
    path.join(process.cwd(), 'public', rel)
  ];
  const found = candidates.find(p => fs.existsSync(p));
  if (!found) {
    return res.status(404).send('Static asset not found');
  }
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
