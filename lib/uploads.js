'use strict';

const path = require('path');
const { sanitizeFileName, isSlotKey } = require('./validation');

/**
 * Upload policy: per-document-type limits enforced on size, MIME, extension and
 * magic bytes. Everything here is pure and unit tested.
 */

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

/** Magic-byte sniffing: the declared MIME type must match the actual content. */
function matchesMagicBytes(mime, buffer) {
  if (!buffer || buffer.length < 4) return false;
  if (mime === 'image/jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mime === 'image/png') return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  if (mime === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mime === 'application/pdf') return buffer.subarray(0, 4).toString('ascii') === '%PDF';
  return false;
}

/**
 * @returns {string|null} error message, or null when the file is acceptable.
 */
function validateUploadedFile(docType, file, resolvedRule = null) {
  const rule = resolvedRule || DOC_RULES[docType];
  if (!rule) return 'Invalid document type.';
  if (!file) return 'No file uploaded.';
  if (!file.size || file.size <= 0 || file.size > rule.maxBytes) {
    return `File size must be under ${Math.round(rule.maxBytes / (1024 * 1024))} MB.`;
  }
  if (!rule.mimes.includes(file.mimetype)) {
    return `Unsupported file type (${file.mimetype}). Allowed: ${rule.mimes.join(', ')}`;
  }
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (!rule.exts.includes(ext)) return `Unsupported file extension (${ext}).`;
  if (!matchesMagicBytes(file.mimetype, file.buffer)) {
    return 'File content does not match the declared file type.';
  }
  return null;
}

function ruleFromSlot(slot) {
  const raw = Number(slot?.max_mb);
  // DB constraint is 1..5; clamp defensively so a bad admin value can never
  // widen the limit beyond 5 MB or collapse it to zero.
  const maxMb = Number.isFinite(raw) ? Math.min(5, Math.max(1, Math.round(raw))) : 5;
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

/** Resolve a document type to its upload rule (built-in first, then admin slots). */
async function resolveDocRule(client, docType, userId) {
  if (DOC_RULES[docType]) return DOC_RULES[docType];
  if (!client || !isSlotKey(docType)) return null;

  const { data: slot } = await client
    .from('document_slots')
    .select('*')
    .eq('slot_key', docType)
    .eq('is_active', true)
    .or(`target_user_id.is.null,target_user_id.eq.${userId}`)
    .maybeSingle();

  if (!slot) return null;
  return ruleFromSlot(slot);
}

function isAllowedDocType(docType) {
  return Boolean(DOC_RULES[docType]) || isSlotKey(docType);
}

module.exports = {
  DOC_RULES,
  DEFAULT_DOCUMENT_SLOTS,
  matchesMagicBytes,
  validateUploadedFile,
  resolveDocRule,
  ruleFromSlot,
  isAllowedDocType,
  sanitizeFileName
};
