'use strict';

/**
 * Re-vendor the in-browser OCR engine (`public/js/ocr/`).
 *
 * Deliberately not an npm dependency: the portal ships plain static files with
 * no build step, and the customer's browser must fetch the engine, its WASM
 * core and the language packs from our own origin (a third-party CDN would see
 * every document photo).
 *
 * Usage:  npm run ocr:vendor
 *
 * Downloads the pinned versions with `npm pack` (needs npm + tar, no build
 * toolchain), then copies only the six files the scanner actually loads.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT_DIR = path.join(__dirname, '..', 'public', 'js', 'ocr');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-vendor-'));

const PACKAGES = [
  { name: 'tesseract.js', version: '7.0.0' },
  { name: 'tesseract.js-core', version: '6.1.2' },
  { name: '@tesseract.js-data/ben', version: '1.0.0' },
  { name: '@tesseract.js-data/eng', version: '1.0.0' }
];

// [tarball path inside the extracted package, destination file]
const FILES = [
  ['tesseract.js-7.0.0/package/dist/tesseract.min.js', 'tesseract.min.js'],
  ['tesseract.js-7.0.0/package/dist/worker.min.js', 'worker.min.js'],
  ['tesseract.js-core-6.1.2/package/tesseract-core-simd-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js'],
  ['tesseract.js-core-6.1.2/package/tesseract-core-lstm.wasm.js', 'tesseract-core-lstm.wasm.js'],
  ['tesseract.js-data-ben-1.0.0/package/4.0.0/ben.traineddata.gz', 'ben.traineddata.gz'],
  // `best_int` is the quantised build: 3.7x smaller than the full model.
  ['tesseract.js-data-eng-1.0.0/package/4.0.0_best_int/eng.traineddata.gz', 'eng.traineddata.gz']
];

const MIN_BYTES = {
  'tesseract.min.js': 40_000,
  'worker.min.js': 80_000,
  'tesseract-core-simd-lstm.wasm.js': 2_000_000,
  'tesseract-core-lstm.wasm.js': 2_000_000,
  'ben.traineddata.gz': 1_000_000,
  'eng.traineddata.gz': 2_000_000
};

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log(`[ocr] working in ${WORK}`);

  for (const pkg of PACKAGES) {
    const spec = `${pkg.name}@${pkg.version}`;
    console.log(`[ocr] downloading ${spec}`);
    execFileSync('npm', ['pack', spec, '--silent'], { cwd: WORK, stdio: ['ignore', 'ignore', 'inherit'] });
  }

  for (const tarball of fs.readdirSync(WORK).filter((file) => file.endsWith('.tgz'))) {
    execFileSync('tar', ['-xzf', path.join(WORK, tarball), '-C', WORK]);
    // @tesseract.js-data/ben -> tesseract.js-data-ben-<version>
    const legacy = path.join(WORK, tarball.replace(/\.tgz$/, ''));
    if (fs.existsSync(legacy)) continue;
    const flat = tarball.replace(/\.tgz$/, '').replace('@', '').replace(/\//g, '-');
    const flatPath = path.join(WORK, flat);
    if (fs.existsSync(flatPath) && !fs.existsSync(legacy)) fs.renameSync(flatPath, legacy);
  }

  let total = 0;
  for (const [from, to] of FILES) {
    const source = path.join(WORK, from);
    if (!fs.existsSync(source)) throw new Error(`missing ${from} — package layout changed?`);
    const target = path.join(OUT_DIR, to);
    fs.copyFileSync(source, target);
    const size = fs.statSync(target).size;
    if (size < (MIN_BYTES[to] || 1)) throw new Error(`${to} looks truncated (${size} bytes)`);
    total += size;
    console.log(`[ocr] ${to.padEnd(34)} ${(size / 1024 / 1024).toFixed(2)} MB`);
  }

  console.log(`[ocr] done — ${(total / 1024 / 1024).toFixed(2)} MB in public/js/ocr`);
  console.log('[ocr] licenses: tesseract.js (Apache-2.0), tessdata (Apache-2.0)');
}

try {
  main();
} finally {
  fs.rmSync(WORK, { recursive: true, force: true });
}
