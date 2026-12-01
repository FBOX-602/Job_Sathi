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
  fetchSheetOrderStatuses,
  updateSheetOrderStatus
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

function validateUploadedFile(docType, file) {
  const rule = DOC_RULES[docType];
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
  '/admin.html',
  '/style.css',
  '/script.js',
  '/admin.js'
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

    res.json({
      user: {
        id: req.user.id,
        email: req.user.email
      },
      profile,
      documents: documents || []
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

    const { data: updated, error } = await supabaseAdmin
      .from('profiles')
      .update(payload)
      .eq('id', req.user.id)
      .select('*')
      .single();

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
    const validationErr = validateUploadedFile(docType, req.file);
    if (validationErr) {
      return res.status(400).json({ error: validationErr });
    }

    const profile = await getOrCreateProfile(req.user);
    const folders = await ensureClientFolders(profile, supabaseAdmin);
    const rule = DOC_RULES[docType];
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

    const validationErr = validateUploadedFile(existing.doc_type, req.file);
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

function getAdminEmails() {
  const raw = process.env.ADMIN_EMAILS || 'fmdomar602@gmail.com';
  return new Set(
    raw
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    const email = String(req.user?.email || '').toLowerCase();
    const allowed = getAdminEmails();
    if (!email || !allowed.has(email)) {
      return res.status(403).json({
        error: 'Access denied. Admin privileges are required.'
      });
    }
    next();
  });
}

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

function parseLinesField(val) {
  if (Array.isArray(val)) return val.map(v => String(v).trim()).filter(Boolean);
  return String(val || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
}

function buildDbJobPayload(b) {
  const title = String(b.title || '').trim();
  const org = String(b.org || '').trim();
  const shortName = String(b.short || '').trim();
  if (!title || !org || !shortName) {
    throw new Error('Title, Organization, and Short Code are required.');
  }

  const category = ['admin', 'education', 'health', 'finance'].includes(b.category) ? b.category : 'admin';
  const status = b.status === 'soon' ? 'soon' : 'open';
  const fee = Math.max(0, Math.round(Number(b.fee ?? 99) || 0));
  const endDate = String(b.end || b.deadline || '').trim();
  const endEn = String(b.endEn || b.deadlineEn || endDate).trim();
  const reqBn = parseLinesField(b.requirements);
  const reqEn = parseLinesField(b.requirementsEn);

  return {
    org,
    org_en: String(b.orgEn || org).trim(),
    short_name: shortName,
    short_en: String(b.shortEn || shortName).trim(),
    title,
    title_en: String(b.titleEn || title).trim(),
    ministry: String(b.ministry || '').trim(),
    ministry_en: String(b.ministryEn || b.ministry || '').trim(),
    category,
    vacancies: String(b.vacancies || '').trim(),
    vacancies_en: String(b.vacanciesEn || b.vacancies || '').trim(),
    grade: String(b.grade || '').trim(),
    grade_en: String(b.gradeEn || b.grade || '').trim(),
    salary: String(b.salary || '').trim(),
    salary_en: String(b.salaryEn || b.salary || '').trim(),
    start_date: String(b.start || '').trim(),
    start_en: String(b.startEn || b.start || '').trim(),
    end_date: endDate,
    end_en: endEn,
    deadline: String(b.deadline || endDate).trim(),
    deadline_en: String(b.deadlineEn || endEn).trim(),
    status,
    fee,
    description: String(b.description || '').trim(),
    description_en: String(b.descriptionEn || b.description || '').trim(),
    requirements: reqBn,
    requirements_en: reqEn.length > 0 ? reqEn : reqBn,
    duties: String(b.duties || '').trim(),
    duties_en: String(b.dutiesEn || b.duties || '').trim(),
    official_url: String(b.official || '#').trim() || '#',
    is_active: b.isActive !== false
  };
}

app.get('/api/jobs', async (req, res) => {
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

app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  try {
    const [jobsRes, ordersRes, profilesRes, docsRes] = await Promise.all([
      supabaseAdmin.from('job_circulars').select('*').order('id', { ascending: false }),
      supabaseAdmin.from('payment_orders').select('*').order('created_at', { ascending: false }),
      supabaseAdmin.from('profiles').select('id, client_code, full_name, mobile_number, email, district, highest_education, created_at').order('created_at', { ascending: false }),
      supabaseAdmin.from('client_documents').select('id, user_id, client_code, doc_type, file_name, mime_type, file_size, created_at').order('created_at', { ascending: false })
    ]);

    res.json({
      adminEmail: req.user.email,
      jobs: (jobsRes.data || []).map(mapDbJobToFrontend),
      jobsError: jobsRes.error?.message || null,
      orders: ordersRes.data || [],
      profiles: profilesRes.data || [],
      documents: docsRes.data || []
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/jobs', requireAdmin, async (req, res) => {
  try {
    const payload = buildDbJobPayload(req.body || {});
    const { data, error } = await supabaseAdmin
      .from('job_circulars')
      .insert(payload)
      .select('*')
      .single();

    if (error) throw new Error(error.message);
    res.status(201).json({ job: mapDbJobToFrontend(data) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/admin/jobs/:id', requireAdmin, async (req, res) => {
  try {
    const jobId = Number(req.params.id);
    if (!Number.isInteger(jobId) || jobId <= 0) {
      return res.status(400).json({ error: 'Invalid circular ID.' });
    }
    const payload = buildDbJobPayload(req.body || {});
    const { data, error } = await supabaseAdmin
      .from('job_circulars')
      .update(payload)
      .eq('id', jobId)
      .select('*')
      .single();

    if (error) throw new Error(error.message);
    res.json({ job: mapDbJobToFrontend(data) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/jobs/:id', requireAdmin, async (req, res) => {
  try {
    const jobId = Number(req.params.id);
    if (!Number.isInteger(jobId) || jobId <= 0) {
      return res.status(400).json({ error: 'Invalid circular ID.' });
    }
    const { error } = await supabaseAdmin
      .from('job_circulars')
      .delete()
      .eq('id', jobId);

    if (error) throw new Error(error.message);
    res.json({ deleted: true, id: jobId });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/admin/orders/:orderId', requireAdmin, async (req, res) => {
  try {
    const orderId = String(req.params.orderId || '').trim();
    const b = req.body || {};
    const paymentStatus = ['Pending', 'Verified', 'Rejected'].includes(b.payment_status) ? b.payment_status : 'Pending';
    const workStatus = ['Pending', 'In Progress', 'Completed', 'Rejected'].includes(b.work_status) ? b.work_status : 'Pending';
    const adminNotes = String(b.admin_notes || '').trim().slice(0, 500);

    const { data: updated, error } = await supabaseAdmin
      .from('payment_orders')
      .update({
        payment_status: paymentStatus,
        work_status: workStatus,
        admin_notes: adminNotes
      })
      .eq('order_id', orderId)
      .select('*')
      .single();

    if (error) throw new Error(error.message);

    let sheetUpdated = false;
    try {
      sheetUpdated = await updateSheetOrderStatus(orderId, {
        payment_status: paymentStatus,
        work_status: workStatus,
        admin_notes: adminNotes
      });
    } catch (_) {}

    res.json({ order: updated, sheetUpdated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/admin/documents/:id/file', requireAdmin, async (req, res) => {
  try {
    const { data: doc, error } = await supabaseAdmin
      .from('client_documents')
      .select('*')
      .eq('id', req.params.id)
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
