'use strict';

/**
 * Are the in-browser OCR assets actually deployed?
 *
 * The scanner runs entirely on the customer's phone, so a missing file cannot
 * be detected server-side at request time — it only shows up as a silent
 * failure in the browser. `/api/healthz` reports the file list once at boot so
 * a bad deploy is visible immediately.
 */

const fs = require('fs');
const path = require('path');

const OCR_DIR = path.join(__dirname, '..', 'public', 'js', 'ocr');

/** Engine, both WASM cores (SIMD + fallback) and the two language packs. */
const REQUIRED_FILES = [
  'tesseract.min.js',
  'worker.min.js',
  'tesseract-core-simd-lstm.wasm.js',
  'tesseract-core-lstm.wasm.js',
  'ben.traineddata.gz',
  'eng.traineddata.gz'
];

let cached = null;

function ocrAssetStatus({ refresh = false } = {}) {
  if (cached && !refresh) return cached;

  const missing = [];
  let bytes = 0;
  for (const file of REQUIRED_FILES) {
    try {
      const stat = fs.statSync(path.join(OCR_DIR, file));
      if (!stat.size) missing.push(file);
      else bytes += stat.size;
    } catch {
      missing.push(file);
    }
  }

  cached = {
    mode: 'browser',
    engine: 'tesseract.js',
    languages: ['ben', 'eng'],
    ready: missing.length === 0,
    missing,
    bytes
  };
  return cached;
}

module.exports = { ocrAssetStatus, REQUIRED_FILES, OCR_DIR };
