/**
 * PoC harness: pdf.js (production path) vs MarkItDown, same documents.
 *
 * It reports text fidelity, table structure, page completeness, parser output
 * and the resource cost of each engine. Nothing here is wired into the app.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { extract as pdfjsExtract } from './bench_pdfjs.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const DOCS = path.join(HERE, 'fixtures', 'documents');
const PY = process.env.MD_PYTHON || '/tmp/mdvenv/bin/python';
const TMP = mkdtempSync(path.join(tmpdir(), 'md-poc-'));

const EXPECTED = {
  'digital_nid_bn.pdf': {
    strings: [
      'মোঃ রহিম উদ্দিন',
      'MD RAHIM UDDIN',
      'মোঃ করিম উদ্দিন',
      'মোসাঃ রহিমা বেগম',
      '১৫/০৮/১৯৯৮',
      '১৯৯৮ ২৩৪৫ ৬৭৮৯০ ১২৩৪',
      'রক্তের গ্রুপ',
      'ঢাকা'
    ],
    fields: {
      name: 'MD RAHIM UDDIN',
      fatherNameBn: 'মোঃ করিম উদ্দিন',
      motherNameBn: 'মোসাঃ রহিমা বেগম',
      dob: '1998-08-15',
      nid: '19982345678901234',
      bloodGroup: 'B+',
      phone: '01700000000',
      district: 'ঢাকা'
    }
  },
  'digital_ssc_marksheet.pdf': {
    strings: ['মাধ্যমিক স্কুল সার্টিফিকেট', 'ঢাকা', 'রোল নং', 'জিপিএ ৪.৮৩', 'বিজ্ঞান', 'পৃষ্ঠা ২'],
    fields: {
      sscBoard: 'Dhaka',
      sscResultOnly: '4.83',
      sscYear: '2018',
      sscGroup: 'Science',
      sscYear2: undefined
    },
    tables: true
  },
  'digital_cv_3jobs.pdf': {
    strings: ['MD RAHIM UDDIN', 'ABC Company', 'XYZ Limited', 'DEF Organization', 'Computer Skills'],
    fields: { name: 'MD RAHIM UDDIN', email: 'rahim@example.com', nationality: 'Bangladeshi', maritalStatus: 'Married' },
    experiences: 3
  },
  'sample_marksheet.xlsx': {
    strings: ['বাংলা', 'English', 'গণিত', 'গ্রেড'],
    fields: {},
    tables: true
  },
  'sample_nid.docx': {
    strings: ['মোঃ রহিম উদ্দিন', 'MD RAHIM UDDIN', '19982345678901234', 'B+'],
    fields: { name: 'MD RAHIM UDDIN' }
  }
};

function markitdown(file) {
  const raw = execFileSync(PY, [path.join(HERE, 'bench_markitdown.py'), file, '--json'], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024
  });
  return JSON.parse(raw);
}

function parseText(text, name) {
  const file = path.join(TMP, `${name}.txt`);
  writeFileSync(file, text, 'utf8');
  const raw = execFileSync(process.execPath, [path.join(HERE, 'parse.mjs'), file, name], { encoding: 'utf8' });
  return JSON.parse(raw);
}

function recall(expected, text) {
  const hits = expected.filter((needle) => text.includes(needle));
  return { hit: hits.length, total: expected.length, missed: expected.filter((item) => !text.includes(item)) };
}

function fieldScore(expected, actual) {
  const keys = Object.keys(expected);
  const ok = keys.filter((key) => String(actual[key] || '') === String(expected[key]));
  return {
    matched: ok.length,
    total: keys.length,
    wrong: keys
      .filter((key) => String(actual[key] || '') !== String(expected[key]))
      .map((key) => ({ key, expected: expected[key], actual: actual[key] || null }))
  };
}

const rows = [];
for (const name of readdirSync(DOCS).sort()) {
  const file = path.join(DOCS, name);
  const expectation = EXPECTED[name] || { strings: [], fields: {} };

  let a = null;
  const isPdf = name.toLowerCase().endsWith('.pdf');
  if (isPdf) {
    try {
      a = await pdfjsExtract(file);
    } catch (error) {
      a = { engine: 'pdf.js', file: name, text: '', pages: [], ms: 0, error: String(error && error.message) };
    }
  } else {
    // pdf.js is a PDF reader: a DOCX has nothing for it to extract.
    a = { engine: 'pdf.js', file: name, text: '', pages: [], ms: 0, skipped: 'not a PDF' };
  }
  let b = null;
  try {
    b = markitdown(file);
  } catch (error) {
    b = { engine: 'markitdown', file: name, text: '', chars: 0, ms: 0, error: String(error).slice(0, 200) };
  }

  const entry = { file: name, engines: {} };
  for (const [label, result] of [
    ['pdf.js', a],
    ['markitdown', b]
  ]) {
    if (result.skipped) {
      entry.engines[label] = { skipped: result.skipped };
      continue;
    }
    const text = result.text || '';
    const parsed = text.trim() ? parseText(text, `${name}-${label}`) : { fieldCount: 0, fields: {}, experiences: 0 };
    entry.engines[label] = {
      chars: text.trim().length,
      pages: (result.pages || []).length || result.page_count || 1,
      pagesWithText: (result.pages || []).filter((page) => page.trim().length > 0).length || null,
      ms: Math.round(result.ms * 100) / 100,
      heapMB: result.heapMB ? Math.round(result.heapMB * 10) / 10 : null,
      rssMB: result.peak_rss_mb ?? null,
      markdownTables: result.markdown_tables ?? 0,
      textRecall: recall(expectation.strings, text),
      fields: parsed.fieldCount,
      fieldKeys: Object.keys(parsed.fields),
      fieldScore: fieldScore(expectation.fields, parsed.fields),
      experiences: parsed.experiences,
      experienceList: parsed.experienceList
    };
  }
  rows.push(entry);
}

const report = { generatedAt: new Date().toISOString(), documents: rows };
writeFileSync(path.join(HERE, 'benchmark-results.json'), JSON.stringify(report, null, 2));
// A compact table for the terminal; the full detail is in benchmark-results.json.
for (const doc of report.documents) {
  console.log('\n== ' + doc.file);
  for (const [name, engine] of Object.entries(doc.engines)) {
    if (engine.skipped) {
      console.log(`   ${name.padEnd(11)} — skipped (${engine.skipped})`);
      continue;
    }
    console.log(
      `   ${name.padEnd(11)} chars=${String(engine.chars).padStart(5)} fields=${String(engine.fields).padStart(2)} ` +
        `recall=${engine.textRecall.hit}/${engine.textRecall.total} tables=${engine.markdownTables} ` +
        `jobs=${engine.experiences} ${engine.ms}ms`
    );
  }
}
