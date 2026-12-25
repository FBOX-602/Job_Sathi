/**
 * Extractor A — the pipeline the site actually ships.
 *
 * It is the same file the browser loads (`public/js/ocr/pdf/pdf.min.mjs`), run
 * under Node with the two DOM stubs pdf.js needs for *text* extraction. No
 * canvas, no rendering: we only compare the text layer.
 */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import path from 'node:path';

// pdf.js touches these at import time even for text-only work.
globalThis.DOMMatrix ||= class { constructor() { this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0; } };
globalThis.Path2D ||= class { constructor() {} };
globalThis.ImageData ||= class {};

const HERE = path.dirname(new URL(import.meta.url).pathname);
const pdfjs = await import('file://' + path.join(HERE, '..', '..', 'public', 'js', 'ocr', 'pdf', 'pdf.min.mjs'));
pdfjs.GlobalWorkerOptions.workerSrc =
  'file://' + path.join(HERE, '..', '..', 'public', 'js', 'ocr', 'pdf', 'pdf.worker.min.mjs');

function pageText(content) {
  let out = '';
  for (const item of content.items || []) {
    if (typeof item.str !== 'string') continue;
    out += item.str;
    out += item.hasEOL ? '\n' : ' ';
  }
  return out;
}

export async function extract(file) {
  const started = performance.now();
  const before = process.memoryUsage().heapUsed;
  const data = new Uint8Array(readFileSync(file));
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
  const pages = [];
  for (let number = 1; number <= doc.numPages; number += 1) {
    const page = await doc.getPage(number);
    const content = await page.getTextContent();
    pages.push(pageText(content).trim());
  }
  await doc.destroy();
  const ms = performance.now() - started;
  const peak = Math.max(0, process.memoryUsage().heapUsed - before);
  return {
    engine: 'pdf.js (production file)',
    file: path.basename(file),
    pages,
    text: pages.join('\n\n'),
    ms,
    heapMB: peak / (1024 * 1024)
  };
}

if (process.argv[2]) {
  const result = await extract(process.argv[2]);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
