#!/usr/bin/env node
'use strict';

/**
 * Read-only Google Drive health check for the operator.
 *
 *   npm run drive-check
 *
 * Prints whether the refresh token in .env still works, which account it points
 * at and how much space is left. Nothing is uploaded, changed or deleted.
 * The same probe powers GET /api/healthz (driveStatus).
 */

require('dotenv').config();
const { probeDrive } = require('../lib/driveStorage');

function human(bytes) {
  if (bytes === null || bytes === undefined) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function maskClientId(value) {
  const id = String(value || '');
  if (!id) return '—';
  return `${id.slice(0, 12)}…${id.slice(-24)}`;
}

(async () => {
  const result = await probeDrive();

  console.log('\nGoogle Drive check');
  console.log('──────────────────');
  console.log('client id   :', maskClientId(process.env.GOOGLE_DRIVE_CLIENT_ID));
  console.log('redirect    :', process.env.GOOGLE_DRIVE_REDIRECT_URI || 'http://localhost:3456/oauth2callback');
  console.log(
    'credentials :',
    result.configured ? 'present' : 'MISSING (GOOGLE_DRIVE_CLIENT_ID / SECRET / REFRESH_TOKEN)'
  );

  if (!result.configured) {
    console.log('\n→ ফাইল আপলোড কাজ করবে না। .env-এ তিনটি ভ্যারিয়েবল দিন, তারপর `npm run drive-auth`।\n');
    process.exitCode = 1;
    return;
  }

  if (!result.reachable) {
    console.log('token       : FAILED');
    console.log('reason      :', result.error);
    if (result.description) console.log('details     :', result.description);
    console.log('\nসমাধান:');
    if (String(result.error).includes('invalid_grant')) {
      console.log('  • refresh token মেয়াদোত্তীর্ণ (Testing-mode OAuth হলে ৭ দিনে হয়)।');
      console.log('  • `npm run drive-auth` চালিয়ে নতুন টোকেন নিন, তারপর Vercel-এ');
      console.log('    GOOGLE_DRIVE_REFRESH_TOKEN আপডেট করে Redeploy করুন।');
      console.log('  • স্থায়ী সমাধান: Google Cloud → OAuth consent screen → Publish app।');
    } else if (/quota/i.test(String(result.error))) {
      console.log('  • Drive ভরে গেছে — জায়গা খালি করুন বা অন্য অ্যাকাউন্টে নতুন টোকেন নিন।');
    } else if (/accessNotConfigured|SERVICE_DISABLED/i.test(String(result.error))) {
      console.log('  • Google Cloud Console → APIs & Services → Library → Google Drive API → Enable।');
    } else {
      console.log('  • Google Cloud-এ OAuth client / Drive API সেটিংস দেখুন।');
      console.log('  • বিস্তারিত: docs/TROUBLESHOOTING_UPLOADS.md');
    }
    console.log('');
    process.exitCode = 1;
    return;
  }

  console.log('token       : OK');
  console.log('account     :', result.account || '—');
  if (result.quota) {
    console.log(
      'free space  :',
      human(result.quota.free),
      result.quota.limit ? `(of ${human(result.quota.limit)})` : ''
    );
  }
  console.log('\n→ ড্রাইভ সংযোগ ঠিক আছে। আপলোডের সমস্যা হলে ফাইলের সাইজ/টাইপ বা Vercel লগ দেখুন।\n');
})().catch((error) => {
  console.error('drive-check failed:', error?.message || error);
  process.exitCode = 1;
});
