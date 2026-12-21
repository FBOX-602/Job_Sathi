# Teletalk সরকারি চাকরি — Handoff Summary

> নতুন চ্যাটে (আসল অ্যাডমিন প্যানেলের রিপোতে) কাজ চালিয়ে নেওয়ার জন্য এই ফাইলটাই যথেষ্ট।
> সর্বশেষ আপডেট: ২০২৬-১২-২৩ · main SHA: `0a6b995` (PR #27 merge)

---

## ১. লক্ষ্য (এক নজরে)

AllJobs (Teletalk) সরকারি পোর্টালের **প্রতিটি পদ** (আজ **৪২৯টি**, প্রতিদিন বাড়ছে) —
সাইটে **আলাদা আলাদা জব কার্ড** হিসেবে দেখানো, ফি ডিফল্ট **৳৯৯**, ডুপ্লিকেট হবে না,
এবং অ্যাডমিন প্যানেল থেকে সাধারণ কার্ডের মতোই **এডিট / দাম বদল / ডিলিট** করা যাবে।

সাথে (আগের ধাপ, আলাদা ফিচার): নতুন সার্কুলার এলে **Telegram-এ নোটিফিকেশন** + ড্যাশবোর্ড,
যা **কিছুই অটো-পাবলিশ করে না** — শুধু জানায়।

---

## ২. উৎস (Source of truth)

```
GET https://alljobs.teletalk.com.bd/api/v1/govt-jobs/list
```

- পাবলিক, কোনো কী/লগইন নেই, **এক কলে সব পদ** (HTML স্ক্র্যাপ নয় — পেজটা React SPA)
- আজকের `count`: **429**
- প্রতিটি রেকর্ডের ফিল্ড: `id`, `job_title`, `job_title_bn`, `job_id` (`GJOB…`),
  `application_site`, `vacancy`, `published_date`, `deadline_date`,
  `organization_id`, `created_at`, `job_utilities_govtorganization { name, name_bn, short_name, website, logo }`
- **নেই:** বেতন/গ্রেড, বয়সসীমা, অভিজ্ঞতা, আবেদন ফি, বিস্তারিত শর্ত
  → `/govt-jobs/details/{id}` ধরনের এন্ডপয়েন্ট নেই (৪০৪), তাই ওই ফিল্ডগুলো **ফাঁকা** রাখা হয়, বানানো হয় না
- কার্ডের লিংক: `https://alljobs.teletalk.com.bd/jobs/government/{orgId}?jobId={id}`,
  আর "আবেদন" লিংক হিসেবে `application_site` (যেমন `https://biwta.teletalk.com.bd/`)

---

## ৩. ডেটাবেস — গন্তব্য টেবিল `public.job_circulars`

এটাই অ্যাডমিন প্যানেলের **“চাকরি বিজ্ঞপ্তি / Job Circular”** সেকশনের টেবিল এবং
সাইটের `/api/jobs` কার্ড লিস্টের সোর্স। তাই এই টেবিলে ঢোকালেই দুই জায়গায় দেখা যায়।

### ৩.১ ফিল্ড ম্যাপিং (Teletalk → job_circulars)

| job_circulars | মান | উৎস |
|---|---|---|
| `org` | বাংলা প্রতিষ্ঠান নাম | `job_utilities_govtorganization.name_bn` |
| `org_en` | ইংরেজি নাম | `…name` (whitespace collapsed) |
| `short_name` / `short_en` | সংক্ষিপ্ত নাম | `…short_name`, না থাকলে নামের প্রথম শব্দ (≤১২ অক্ষর) |
| `title` | বাংলা পদ | `job_title_bn` |
| `title_en` | ইংরেজি পদ | `job_title` |
| `vacancies` / `vacancies_en` | শূন্যপদ (`৪` / `4`) | `vacancy` (শূন্য বাদ) |
| `start_date` / `start_en` | `২২ ডিসেম্বর ২০২৬` / `22 Dec 2026` | `published_date` (Asia/Dhaka) |
| `end_date` / `end_en` | `২০ জানুয়ারি ২০২৭` / `20 Jan 2027` | `deadline_date` |
| `deadline` / `deadline_en` | উপরের মতোই | `deadline_date` |
| `status` | `open`, মেয়াদ পার হলে `soon` (চেক কনস্ট্রেইন্ট `open\|soon`) | তারিখ থেকে হিসাব |
| `fee` | **99** | ফিক্সড ডিফল্ট (API/CLI দিয়ে বদলানো যায়) |
| `official_url` | আবেদনের লিংক | `application_site` → না থাকলে পোর্টাল লিংক |
| `job_code` | `GJOB15847` (কার্ডে দেখায়) | `job_id` |
| `source` | `teletalk` (ম্যানুয়াল কার্ড = `manual`) | কনস্ট্যান্ট |
| `external_id` | `15847` | `id` (ডুপ্লিকেট আটকানোর মূল চাবি) |
| `source_url` | পোর্টালে মূল বিজ্ঞপ্তির লিংক | তৈরি করা |
| `source_label` | `AllJobs by Teletalk` | কনস্ট্যান্ট |
| `category` | `admin` (চেক কনস্ট্রেইন্টে অনুমোদিত মান) | ডিফল্ট |
| `ministry`, `grade`, `salary`, `description`, `requirements`, `duties` | খালি (`''` / `[]`) | API-তে নেই |
| `is_active` | `true` | সব কার্ড দৃশ্যমান |

### ৩.২ নতুন কলাম (migration `20261223000001_teletalk_public_cards.sql`)

```sql
alter table public.job_circulars add column if not exists source text not null default 'manual';
alter table public.job_circulars add column if not exists external_id bigint;
alter table public.job_circulars add column if not exists source_url text not null default '';
alter table public.job_circulars add column if not exists source_label text not null default '';
alter table public.job_circulars add column if not exists imported_at timestamptz not null default now();

create unique index if not exists job_circulars_source_external_idx
  on public.job_circulars (source, external_id) where external_id is not null;
create index if not exists job_circulars_source_idx
  on public.job_circulars (source, id desc);
```

### ৩.৩ ডুপ্লিকেট চেক — তিন স্তর

1. `unique (source, external_id)` — একই Teletalk পদ দুইবার ঢুকতে পারবে না
2. `unique (job_code)` (আগের bulk-entry মাইগ্রেশন) — একই `GJOB…` কোডও দুইবার নয়
3. সফটওয়্যার লেভেল: ইম্পোর্টার আগে থেকেই `source='teletalk'` আইডি পড়ে বাদ দেয়;
   SQL-এ `on conflict do nothing`; সার্ভারে `ignoreDuplicates: true`
   → **আপনার বদলানো দাম কখনো ওভাররাইট হয় না**

### ৩.৪ আগের ফিচারের টেবিল (Telegram নজরদারি)

| টেবিল | কাজ |
|---|---|
| `teletalk_seen_jobs` | একবার রিপোর্ট হওয়া প্রতিটি post id (ডুপ্লিকেট আটকায়) |
| `teletalk_watch_runs` | প্রতিটি চেকের লগ (status/fetched/fresh/notified) |
| `teletalk_watch_settings` | ড্যাশবোর্ডে বসানো Telegram টোকেন+চ্যাট আইডি (`daily_heartbeat`, `last_heartbeat_at`) |

---

## ৪. কোড — কোন ফাইলে কী

| ফাইল | কাজ |
|---|---|
| `lib/teletalkWatch.js` | pure: পোর্টাল JSON → normalised jobs (`normaliseJob`, `extractJobs`), গ্রুপিং, বাংলা ফরম্যাট, `jobPortalUrl` |
| `lib/teletalkImport.js` | **pure ম্যাপিং**: Teletalk post → `job_circulars` সারি (উপরের টেবিল), `formatBnDate/formatEnDate`, `DEFAULT_FEE = 99`, `IMPORT_SOURCE = 'teletalk'` |
| `lib/teletalkImportRunner.js` | `importTeletalkJobs()` — fetch → diff → ১০০-সারির chunk upsert, ব্যর্থ হলে সারি-ধরে-সারি ফলব্যাক, `conflicts` গণনা; `countPublicCards()` |
| `lib/teletalkSqlExport.js` | `buildImportSql(rows)` / `buildImportSqlFromJobs(jobs)` — idempotent `insert … on conflict do nothing`, কোট ইস্কেপিং, jsonb কাস্ট |
| `lib/teletalkStore.js` | `teletalk_*` টেবিলের স্টোরেজ (মাইগ্রেশন না থাকলে `migration_pending`) |
| `lib/telegram.js` | Telegram Bot API (টোকেন নরমালাইজ, `getMe`, `getUpdates`, `sendMessage`, মাস্কিং) |
| `lib/teletalkWatchRunner.js` | নজরদারি অর্কেস্ট্রেশন (baseline/dedupe/notify/দৈনিক পিং) |
| `routes/teletalkRoutes.js` | সব API (নিচে দেখুন) |
| `public/admin-teletalk.html` + `public/js/admin-teletalk.js` | অ্যাডমিন ড্যাশবোর্ড (সেটআপ, চেক, ইম্পোর্ট, লাইভ কাউন্ট) |
| `lib/catalog.js` | `/api/jobs`-এর ম্যাপার + `expired` হিসাব (কার্ডে “মেয়াদ শেষ” ব্যাজ) |
| `public/script.js` | কার্ড রেন্ডারার — শুধু ব্যাজ লেবেল যোগ (`expired`), বাকি UI অপরিবর্তিত |
| `scripts/export-teletalk-sql.js` | **standalone এক্সপোর্টার**: `npm run export:teletalk` → `.sql` ফাইল |
| `supabase/migrations/20261222000001_teletalk_job_watch.sql` | নজরদারির ৩টি টেবিল |
| `supabase/migrations/20261223000001_teletalk_public_cards.sql` | `job_circulars`-এ ৫টি additive কলাম + ২টি ইনডেক্স |
| `docs/supabase-setup-all.sql` | **সব মাইগ্রেশন একসাথে** (৪টি অংশ) — Supabase-এ এটাই রান করতে হয় |
| `docs/TELETALK_WATCH.md` | বাংলা রানবুক (নজরদারি + ইম্পোর্ট + দৈনিক পিং) |
| `tests/teletalk-watch.test.js` (৩৩), `tests/teletalk-import.test.js` (১৫) | মোট **২১১টি টেস্ট** (`node --test`) |

---

## ৫. API সারফেস (সবই `requireAdmin`-এর পেছনে, `logAdminActivity`-তে অডিট হয়)

| মেথড + পথ | কাজ |
|---|---|
| `GET /api/admin/teletalk` | ড্যাশবোর্ড ডেটা + `publicCards {available,total,imported}` + `telegram` স্টেট |
| `POST /api/admin/teletalk/check` | এখনই চেক (`{seed, dryRun}`) |
| `POST /api/admin/teletalk/import` | **বাল্ক ইম্পোর্ট** (`{dryRun, fee}`) — একমাত্র রাইট পাথ |
| `GET /api/admin/teletalk/import/sql` | একই সারিগুলো `.sql` ফাইল হিসেবে (?fee=) |
| `POST /api/admin/teletalk/settings` | টোকেন/চ্যাট + `dailyHeartbeat` সেভ |
| `POST /api/admin/teletalk/telegram/discover` | টোকেন যাচাই + চ্যাট তালিকা (`getMe`+`getUpdates`) |
| `POST /api/admin/teletalk/telegram/test` | টেস্ট মেসেজ |
| `GET\|POST /api/cron/teletalk-watch` | Cron (`Authorization: Bearer $CRON_SECRET`, না থাকলে admin-only) |
| `GET /api/jobs` (public) | `job_circulars` → কার্ড লিস্ট (`is_active !== false`) |

---

## ৬. ডিপ্লয় ও শিডিউল

- **Vercel প্রজেক্ট:** `job-sathi` (team `fbox-602s-projects`) · Production: `myapplication.mdomar.com`
- **Cron:** `/api/cron/teletalk-watch` → `20 4 * * *` (সকাল ১০:২০ ঢাকা)
  Hobby প্ল্যানে দিনে ১টি; বেশি লাগলে cron-job.org + `Bearer $CRON_SECRET`
- **Env:** `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET` (আছে) ·
  `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` (ঐচ্ছিক — ড্যাশবোর্ডেই সেভ হয়) · `TELETALK_LIST_URL` (ঐচ্ছিক)

---

## ৭. PR ইতিহাস (এই ফিচারে)

| PR | বিষয় |
|---|---|
| #20 | নজরদারি + Telegram (মূল ফিচার) |
| #21 | টোকেন ড্যাশবোর্ড থেকেই — `teletalk_watch_settings`, discover/test |
| #22 | SQL কমেন্ট ফিক্স (৩টি টেবিল) |
| #23 | দৈনিক “নতুন কিছু নেই / চালু আছে” পিং (heartbeat) |
| #24 | **৪২৯টি পদ → আলাদা পাবলিক কার্ড** (ইম্পোর্ট + `source`/`external_id` + “মেয়াদ শেষ” ব্যাজ) |
| #25 | “সাইটে কার্ড” লাইভ কাউন্টার |
| #26 | SQL ডাউনলোড ফলব্যাক + সারি-ধরে-সারি ডুপ্লিকেট সহনশীলতা |
| #27 | ড্যাশবোর্ড স্ক্রিপ্ট ক্যাশে-বাস্ট (`?v=`) |

---

## ৮. কাজ চালানোর তিনটি উপায় (সবই একই সারি তৈরি করে)

```bash
# ১) লোকাল: Node 18+ লাগবে, npm install ছাড়াই চলে
npm run export:teletalk                 # → teletalk-import-<date>.sql  (fee 99)
node scripts/export-teletalk-sql.js 149 # অন্য ডিফল্ট ফি
TELETALK_LIST_URL=… npm run export:teletalk
```

2. **ড্যাশবোর্ড:** `/admin-teletalk.html` → “সাইটে যোগ করুন” (সরাসরি DB-তে লেখে) অথবা
   “SQL ফাইল নামাও” (ফাইল ডাউনলোড)
3. **সার্ভার API:** `POST /api/admin/teletalk/import` (admin bearer)

তারপর যাচাই:

```sql
select source, count(*) from public.job_circulars group by source;
select count(*) filter (where fee = 99) from public.job_circulars where source = 'teletalk';
```

---

## ৯. সীমাবদ্ধতা ও সতর্কতা (নতুন চ্যাটে যেন ভুল না হয়)

- **এই স্যান্ডবক্সে নেটওয়ার্ক নেই** `supabase.co` / `alljobs.teletalk.com.bd` / `*.vercel.app`-এ
  → এখান থেকে DDL/DML চালানো বা স্ক্র্যাপিং করা যায় না। ফিক্সচার/টেস্ট দিয়ে যাচাই করতে হবে,
  আর আসল INSERT চালাবে ইউজার (SQL Editor) বা Vercel (বাটন)।
- বেতন/বয়স/গ্রেড API-তে নেই — ফাঁকা রাখা হয়েছে, বানানো হয়নি।
- পোর্টালের ToS/কপিরাইট: শুধু ফ্যাক্ট (পদ, প্রতিষ্ঠান, তারিখ, লিংক) রাখা হয়েছে এবং
  সোর্স লিংক + “AllJobs by Teletalk” অ্যাট্রিবিউশন দেওয়া আছে; PDF টেক্সট কপি করা হয়নি।
- `status` কনস্ট্রেইন্ট `open|soon` — তাই “মেয়াদ শেষ” আলাদা স্ট্যাটাসে সেভ হয় না,
  `lib/catalog.js` তারিখ থেকে হিসাব করে কার্ডে ব্যাজ দেখায়।

---

## ১০. নতুন চ্যাটে প্রথম কাজগুলো (আসল অ্যাডমিন প্যানেলে)

1. আসল প্যানেলের রিপো ও সাইটের লিংক জেনে নিন; কোন টেবিল/ফিল্ডে প্যানেল লেখে সেটা মিলিয়ে নিন —
   ধরে নেওয়া হচ্ছে **একই Supabase, একই `job_circulars`** (তাহলে ৪২৯টি কার্ড এমনিতেই প্যানেলে দেখাবে)।
2. প্যানেলের লিস্টে `source` কলাম দেখিয়ে `teletalk` ব্যাজ/ফিল্টার যোগ করা (কোনটা অটো-আসা বোঝার জন্য)।
3. প্যানেলের এডিট ফর্মে ফি এডিট ঠিক আছে কি না নিশ্চিত করা; ইম্পোর্ট পরে চালালেও দাম না বদলায় (আগেই নিশ্চিত)।
4. দরকার হলে: নতুন পদ এলে অটো-ইম্পোর্ট (শুধু নতুনগুলো), মেয়াদোত্তীর্ণ কার্ডের জন্য “আর্কাইভ” ফিল্টার,
   এবং `job_title` ভিত্তিক ডুপ্লিকেট রিপোর্ট।
