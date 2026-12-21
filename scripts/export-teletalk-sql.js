#!/usr/bin/env node
'use strict';

/**
 * Standalone Teletalk → SQL exporter (zero dependencies).
 *
 * Use this when the dashboard button is not reachable, or when you would rather
 * run the bulk import yourself from a terminal / CI:
 *
 *   node scripts/export-teletalk-sql.js            # fee 99, writes ./teletalk-import-<date>.sql
 *   node scripts/export-teletalk-sql.js 149        # different default fee
 *   node scripts/export-teletalk-sql.js 99 out.sql # explicit output file
 *
 * Needs Node 18+ (global fetch). No npm install required — it only reuses the
 * repository's own pure mapping modules, so the file it writes is byte-for-byte
 * the same set of rows the server-side importer would insert.
 *
 * The generated statement is idempotent (`on conflict do nothing`), so it can be
 * pasted into the Supabase SQL editor more than once: duplicates are skipped and
 * prices you already edited are never overwritten.
 */

const fs = require('node:fs');
const path = require('node:path');

const { extractJobs, DEFAULT_LIST_URL, SOURCE_LABEL } = require('../lib/teletalkWatch');
const { buildImportSqlFromJobs } = require('../lib/teletalkSqlExport');
const { DEFAULT_FEE } = require('../lib/teletalkImport');

async function main() {
  const feeArg = process.argv[2];
  const outArg = process.argv[3];
  const fee = Number.isFinite(Number(feeArg)) && feeArg !== undefined ? Math.max(0, Math.trunc(Number(feeArg))) : DEFAULT_FEE;
  const listUrl = process.env.TELETALK_LIST_URL || DEFAULT_LIST_URL;
  const stamp = new Date().toISOString().slice(0, 10);
  const outFile = path.resolve(process.cwd(), outArg || `teletalk-import-${stamp}.sql`);

  console.log(`[teletalk-export] source: ${listUrl}`);
  console.log(`[teletalk-export] default fee: ৳${fee}`);

  const response = await fetch(listUrl, {
    headers: { Accept: 'application/json', 'User-Agent': 'JobSathi-TeletalkExport/1.0' }
  });
  if (!response.ok) throw new Error(`Teletalk API responded with HTTP ${response.status}.`);
  const payload = await response.json();

  const jobs = extractJobs(payload);
  if (!jobs.length) throw new Error('Teletalk returned no government jobs — nothing to export.');

  const { sql, rows } = buildImportSqlFromJobs(jobs, { fee, batchLabel: `${jobs.length} posts` });
  fs.writeFileSync(outFile, sql, 'utf8');

  console.log(`[teletalk-export] posts found: ${jobs.length}`);
  console.log(`[teletalk-export] rows written: ${rows}`);
  console.log(`[teletalk-export] file: ${outFile}`);
  console.log(`[teletalk-export] source label: ${SOURCE_LABEL}`);
  console.log('');
  console.log('Next: Supabase → SQL Editor → paste the whole file → Run.');
  console.log("Verify: select source, count(*) from public.job_circulars group by source;");
}

main().catch((error) => {
  console.error(`[teletalk-export] failed: ${error.message}`);
  process.exitCode = 1;
});
