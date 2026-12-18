# Admin Panel ↔ Server ↔ Database — Compatibility Audit

**Date:** 2026-12-18 · **Scope:** read-only verification. No code in the admin repo was changed, no SQL was run against any database.
**Repos:** `FBOX-602/Job_Sathi` (public site, this repo) · `FBOX-602/job-Shatha-admin` (admin panel)
**Projects:** Vercel `job-sathi` (`prj_sl7c9Oihu56hAyIt52eaoM8QTX7r`) · Vercel `job-shatha-admin` (`prj_tAwsiUgfryYSz9n2u7jBG70W7md0`)

---

## 1. Topology — what is actually connected to what

```
browser ──► job-sathi (Express) ──► Supabase (service role) ──► one Postgres DB
browser ──► job-shatha-admin (Express) ──► Supabase (service role) ──┘
                     └──► Google Drive (same root folder) / Google Sheets
```

| Question | Answer (verified) |
| --- | --- |
| Does the panel call the public site's API? | **No.** Every route in `job-Shatha-admin/server.js` is its own (`/api/login`, `/api/session`, 26 × `/api/admin/*`). The public site's `/api/admin/*` (admin auth via `ADMIN_EMAILS` / `admin_users`) is a *separate* surface. |
| Which key does the panel use? | `SUPABASE_SERVICE_ROLE_KEY` only (`server.js:46-58`). No anon key in the panel, no Supabase calls from its browser code. |
| Same database? | Yes — both read `SUPABASE_URL` from env; the panel's `.env.example` names the same project as the site's Vercel env. Nothing hardcoded. |
| Same Drive account? | Both read `GOOGLE_DRIVE_ROOT_FOLDER_ID` / `GOOGLE_DRIVE_REFRESH_TOKEN` from env. **Values must match** (see §5). |
| Does our recent refactor break the panel? | **No.** All three tables our migration creates (`promo_redemptions`, `admin_users`, `credential_access_logs`) are unused by the panel; the columns we add to `profiles` / `payment_orders` are additive with defaults. |

**Conclusion:** the two apps are independently deployed but share one database. Our hardening changes did not touch any table or column the panel depends on.

---

## 2. What matches (verified column by column)

| Panel operation | Table | Verdict |
| --- | --- | --- |
| Create/update circular | `job_circulars` | every key sent exists in the schema ✔ |
| Create/update promo | `promo_codes` | `code, description, discount_type, discount_value, max_discount, min_order_amount, usage_limit, expires_at, is_active` — all exist ✔ |
| Order status update | `payment_orders` (`payment_status`, `work_status`, `admin_notes`) | ✔ (see caveat in §3-7) |
| Application update | `job_applications` (`status`, `submitted_at`, `completed_at`) | ✔ |
| Client / slot / delivery management | `profiles`, `document_slots`, `application_deliveries`, `client_documents` | ✔ |
| Auth | own login (username + scrypt hash + HMAC token, login rate-limited) | ✔ no dependency on the site |
| RLS / grants | service role bypasses RLS; the column-level grants our migration adds target `anon`/`authenticated` only | ✔ panel unaffected |

---

## 3. Mismatches found (panel writes columns this schema does not have)

Each row below is rejected by PostgREST (`PGRST204 — could not find the column … in the schema cache`). Three of them are wrapped in `try {} catch {}`, so **they fail silently**.

| # | Panel writes | Schema has | Consequence |
| --- | --- | --- | --- |
| 1 | `admin_activity_logs.actor` (`server.js:391`) | `admin_user` | Admin action history is **never written** (error swallowed at `:397`) — the audit trail in the panel is empty. |
| 2 | `application_status_history.order_id` (`:859`, `:945`, `:1100`-ish block) | *(no such column)* | Status-timeline rows are **never written**; no exception is surfaced. |
| 3 | `application_status_history.is_visible_to_customer` (`:864`, `:950`) | `is_customer_visible` | same insert as #2 — fails with it. |
| 4 | `google_sheets_sync_logs.action` (`:404`) | `direction` (`to_sheet`/`from_sheet`) | Sheet-sync log rows are never written (swallowed at `:409`). |
| 5 | `google_sheets_sync_logs.payload_summary` (`:407`) | `details` | same insert as #4. |
| 6 | `notifications.type, title_bn, title_en, body_bn, body_en, related_order_id` (`:750-757`, `:961-975`, `:1105-1120`) | `title`, `message`, `order_id`, `is_read`, `user_id`, `application_id` | **Customers never receive the "order updated" notification** the admin triggers (swallowed at `:385`). This is a customer-facing defect, not just logging. |
| 7 | `payment_orders.sheet_sync_error` (`:715`, `:803`) | *(no such column)* | Only fires when `ENABLE_GOOGLE_SHEETS=true`. `updateSheetOrderStatus()` returns `false` early when Sheets are off, so the field stays `undefined` and the PATCH works. With Sheets **enabled and failing**, the whole order PATCH is rejected → admin cannot change payment/work status (400). |

> **Caveat that decides everything:** the columns above are missing *according to this repository's migrations*. The live database may have drifted (someone may have added them in the Supabase dashboard). That is why §6 starts with a read-only query instead of a fix.

---

## 4. Data-overwrite risk in the panel's job editor (not a schema issue)

`buildDbJobPayload()` (`server.js:235-267`) hardcodes blanks for fields its form does not collect:

```js
category: 'admin', vacancies: '', vacancies_en: '', grade: '', grade_en: '',
salary: '', salary_en: '', description: '', description_en: '',
requirements: [], requirements_en: [], duties: '', duties_en: ''
```

`POST` **and** `PUT /api/admin/jobs/:id` both use this payload, so **editing an existing circular from the panel erases its category, vacancy count, grade, salary, description, requirements and duties**, and `official_url` falls back to `'#'`. The public site then shows an empty card for that job.

This is the one finding that can destroy existing content — worth fixing before the panel is used to edit live circulars.

---

## 5. Environment checklist (verify in Vercel → Project → Settings → Environment Variables)

Must be **identical** in both projects, otherwise the apps read/write different places:

| Variable | Why it matters |
| --- | --- |
| `SUPABASE_URL` | must point at the same project — **neither repo hardcodes it**, so the only source of truth is the env var in both projects |
| `SUPABASE_SERVICE_ROLE_KEY` | same project's service key |
| `CREDENTIAL_ENCRYPTION_KEY` | **critical** — PINs/passwords are encrypted with this key; a different key in the panel means the site cannot decrypt what the panel stored (and vice-versa). Both projects show the same key comment ("shared with Admin Desk"), but the values are encrypted in the API response and cannot be compared programmatically. |
| `GOOGLE_DRIVE_ROOT_FOLDER_ID` | both must use the same root folder |
| `GOOGLE_DRIVE_REFRESH_TOKEN` / client id+secret | same Google account, or uploads land in a drive the other app cannot see |
| `ENABLE_GOOGLE_SHEETS` | panel syncs the Sheet only when this is exactly `true`; it is **not set** in either project today, so Sheets sync is currently off in both — which is why mismatch #7 is dormant |

---

## 6. How to confirm against the live database (read-only, safe)

Run in Supabase → SQL Editor. It only **reads** `information_schema`:

```sql
select table_name, column_name
from information_schema.columns
where table_schema = 'public'
  and table_name in ('admin_activity_logs','application_status_history',
                     'google_sheets_sync_logs','notifications','payment_orders')
  and column_name in ('admin_user','actor','is_customer_visible','is_visible_to_customer',
                      'order_id','direction','action','details','payload_summary',
                      'sheet_sync_error','title','message','related_order_id',
                      'body_bn','body_en','title_bn','title_en')
order by table_name, column_name;
```

Interpretation:
- If `actor`, `is_visible_to_customer`, `action`, `payload_summary`, `sheet_sync_error` **do not appear** → the seven failures above are real and silent.
- If they **do appear** → the live DB has drifted from these migrations (which itself is worth capturing as a migration so a fresh environment behaves the same).

## 7. The fix list (no code changed yet)

| # | Fix | Where |
| --- | --- | --- |
| 1 | `actor` → `admin_user` | panel `server.js:391` |
| 2-3 | drop `order_id`, rename `is_visible_to_customer` → `is_customer_visible` | `server.js:857-865`, `:943-951`, `:1095-1115` |
| 4-5 | `action` → `direction: 'to_sheet'`, `payload_summary` → `details` | `server.js:402-408` |
| 6 | send `title` / `message` / `order_id` (keep the BN/EN text inside them) | `server.js:750-757`, `:961-975`, `:1105-1120` |
| 7 | drop `sheet_sync_error` or store it in `details` of the sheet log | `server.js:715`, `:803` |
| 8 | make `buildDbJobPayload` only send fields present in the request (patch-style update) | `server.js:235-267` |
| 9 | surface `error` from the swallowed inserts (at least `console.warn`) | `server.js:383-410` |

None of these touch the schema, so the existing database stays exactly as it is.

---

## 8. What was **not** done

- No SQL was executed, no migration applied, no `db push` / `db reset` / `prisma` command (this repo has no ORM).
- The admin repository was cloned to a temporary directory for reading only; **nothing was committed or pushed there**.
- No change to either deployment.

---

## 9. "প্যানেলের জব সাইটে দেখা যাচ্ছে না" — কারণ ও নির্ণয় (2026-12-18 যোগ)

### যেটা নিশ্চিতভাবে জানা গেল

| তথ্য | মান |
| --- | --- |
| সাইটের প্রকল্প | `job-sathi` (`prj_sl7c9…`) |
| সাইটের `SUPABASE_URL` | `https://swjlannnkyjmvwfzhmpp.supabase.co` (**plain** env, পাঠযোগ্য) |
| সাইটের verdict এন্ডপয়েন্ট | `/api/public-config` → `backendReady` (DB কানেক্টেড কি না) · `/api/jobs` → আসল জব লিস্ট |
| প্যানেলের প্রকল্প | `job-shatha-admin` (`prj_tAws…`), production `READY/PROMOTED` |
| প্যানেলের `SUPABASE_URL` | env-এ **আছে**, কিন্তু `encrypted` — মান পাঠা যায় না (ইচ্ছাকৃতভাবে পড়িনি) |
| সাইটের `GOOGLE_SHEET_ID` | `1pB3idlbA4_SJDcv…UaXA` — **প্যানেলের `lib/sheetsStorage.js:3`-এ হার্ডকোড করা একই আইডি** → প্যানেল এই প্রজেক্টের জন্যই বানানো |
| সাইটের `CREDENTIAL_ENCRYPTION_KEY` মন্তব্য | "AES-256-GCM key **shared with Admin Desk**" |
| Deployment Protection | `all_except_custom_domains` → **কাস্টম ডোমেইন `myapplication.mdomar.com` পাবলিক**; শুধু `*.vercel.app` লগইন চায় |

অর্থাৎ কোড-আর্কিটেকচার ঠিক আছে; **একমাত্র অজানা হলো প্যানেলের `SUPABASE_URL`-এর মান সাইটের মতোই কি না**। ওটা প্রতি-প্রজেক্ট env, আর Vercel-এ এটা `encrypted` টাইপ, তাই তুলনা করতে হলে হয় আপনি Vercel UI-তে দেখবেন, নয় Supabase ড্যাশবোর্ডে ডেটা মিলিয়ে দেখতে হবে।

### সাইট কীভাবে জব দেখায় (কোড অনুযায়ী)

1. `GET /api/jobs` → `job_circulars` থেকে `select('*').eq('is_active', true).order('id')` (`routes/publicRoutes.js:44-58`)।
2. `client` না থাকলে (service key নেই) রেসপন্স `{ jobs: null }` → `public/script.js:4063` চেক করে `Array.isArray && length > 0`, নাহলে **বিল্ট-ইন ডেমো জব** দেখিয়ে দেয় (কোনো এরর দেখায় না)।
3. হোমপেজে সর্বোচ্চ **৬টা** কার্ড (`data-limit="6"`, ক্যাটাগরিতে ৪) — বাকিগুলো `jobs.html`-এ "See More Circulars" দিয়ে।
4. প্যানেল প্রতিটি জব `category: 'admin'` দিয়ে লেখে — তাই সব প্যানেল-জব "প্রশাসনিক" চিপে পড়ে।

### ৩ ধাপের নির্ণয় (আপনার ব্রাউজারে, ~১ মিনিট)

| ধাপ | কী করবেন | কী বোঝা যাবে |
| --- | --- | --- |
| ১ | খুলুন `https://myapplication.mdomar.com/api/public-config` | `"backendReady": true` না হলে সাইটের DB কানেকশনই নেই (env/ডিপ্লয় সমস্যা) |
| ২ | খুলুন `https://myapplication.mdomar.com/api/jobs` | `"jobs": null` → সার্ভারে Supabase client নেই · `"jobs": []` → **ভিন্ন/খালি ডেটাবেস** · লম্বা লিস্ট → ডেটা আসছে, সমস্যা UI-তে |
| ৩ | Supabase ড্যাশবোর্ড (প্রজেক্ট `swjlannnkyjmvwfzhmpp`) → Table editor → `job_circulars` | সারি সংখ্যা + `is_active` দেখুন। প্যানেলে যে জবগুলো দেখছেন সেগুলো এখানে আছে কি না |

### ফলাফল অনুযায়ী সমাধান

- **ধাপ ৩-এ জব নেই** → প্যানেলের `SUPABASE_URL` অন্য প্রজেক্টে পয়েন্ট করা। Vercel → `job-shatha-admin` → Settings → Environment Variables → `SUPABASE_URL` বদলে সাইটের URL দিন, তারপর Redeploy। (এই পরিবর্তনটা আমি করব না — env বদলানো আপনার সম্মতি সাপেক্ষ।)
- **ধাপ ৩-এ জব আছে কিন্তু `is_active = false`** → প্যানেলের জব লিস্টে "পাবলিশ করুন" চাপুন (সাইট শুধু `is_active = true` দেখায়)।
- **ধাপ ২-এ লম্বা লিস্ট কিন্তু পেজে কম** → বাগ নয়, ডিজাইন: হোমপেজে ৬টা, পুরো লিস্ট `jobs.html`-এ (আপনার দেওয়া ব্রিফ অনুযায়ী)।
- **জব দেখাচ্ছে কিন্তু কার্ড ফাঁকা** (বেতন/বিবরণ নেই) → §4-এর `buildDbJobPayload` ওভাররাইট বাগ।

---

## 10. সাইটে যে পরিবর্তন করা হয়েছে (প্যানেলে হাত না দিয়ে)

**নিয়ম:** প্যানেল একটা সার্কুলার/সার্ভিসকে "প্রকাশিত" ধরে যতক্ষণ `is_active` স্পষ্টভাবে `false` না হয় (প্যানেল কোডে `isActive !== false`)। আমাদের সাইট কিন্তু `.eq('is_active', true)` দিয়ে পড়ত — অর্থাৎ যে সারিগুলোর ফ্ল্যাগ কখনো লেখা হয়নি (`NULL`), সেগুলো **প্যানেলে দেখা যেত, সাইটে দেখা যেত না**। আমাদের নিজের `lib/pricing.js` ও `lib/orders.js` অবশ্য প্যানেলের নিয়মই ব্যবহার করত — শুধু পাবলিক লিস্টিংটাই আলাদা ছিল।

**ঠিক করা হয়েছে** (`routes/publicRoutes.js`):
- `/api/jobs` ও `/api/services` এখন সব সারি আনে, তারপর `is_active !== false` দিয়ে ফিল্টার করে — প্যানেলের সাথে হুবহু এক নিয়ম।
- প্যানেল থেকে "Hide/লুকান" করা সারি (`is_active = false`) আগের মতোই সাইটে দেখাবে না।
- ডেটাবেসে কিছুই বদলানো হয়নি; কোনো নতুন endpoint নেই।

**পরীক্ষা:** `tests/publication-parity.test.js` — প্যানেল-ধরনের সারি (true / NULL / absent / false) দিয়ে যাচাই। `npm test` ১৩৩/১৩৩ পাস, eslint ০ সমস্যা।

**সীমা:** যদি প্যানেলের `SUPABASE_URL` সাইটের `swjlannnkyjmvwfzhmpp` ছাড়া অন্য প্রজেক্টে পয়েন্ট করা থাকে, কোনো কোড-পরিবর্তনই সেটা ঠিক করতে পারবে না — সেটা Vercel env-এর ব্যাপার (প্যানেল প্রজেক্ট: `job-shatha-admin` → Settings → Environment Variables)।

---

## 11. সংযোগ যাচাই — সম্পন্ন (2026-12-18)

| যাচাই | ফল |
| --- | --- |
| `job-shatha-admin` → `SUPABASE_URL` | `https://swjlannnkyjmvwfzhmpp.supabase.co` |
| `job-sathi` (সাইট) → `SUPABASE_URL` | `https://swjlannnkyjmvwfzhmpp.supabase.co` |
| সিদ্ধান্ত | **একই Supabase প্রজেক্ট — একই ডেটাবেস।** প্যানেল ও সাইটের মধ্যে আলাদা কোনো "কানেকশন" বানানোর কিছু নেই; ডেটাবেসটাই যোগসূত্র। |

সাইটের টেবিলে কোনো সারি মুছিনি, সরাইনি — কোনো `DELETE`/`TRUNCATE`/`DROP`, `db push` বা মাইগ্রেশন কখনো চালানো হয়নি। প্যানেলে জমা হওয়া ডেটা `job_circulars` / `service_packages`-এ অক্ষত আছে; সাইট প্রতি রিকোয়েস্টে সেখান থেকেই পড়ে (`Cache-Control: no-store`)।

লাইভ যাচাইয়ের একমাত্র ধাপ (ব্রাউজারে): `https://myapplication.mdomar.com/api/jobs` → `"jobs"` অ্যারে হলে ডেটা আসছে, `null` হলে সাইটের `SUPABASE_SERVICE_ROLE_KEY` সমস্যা।

---

## 12. প্যানেল এখন নিজের ডোমেইনে (2026-12-18)

- `admin.mdomar.com` → `job-shatha-admin` প্রকল্পে যোগ করা হয়েছে (`verified: true`, `misconfigured: false`, SSL স্বয়ংক্রিয়ভাবে ইস্যু হয়)।
- প্যানেল আগের মতোই **নিজের সার্ভার** (`job-shatha-admin`) চালায়, শুধু এখন আপনার ডোমেইন থেকে খোলে: `https://admin.mdomar.com`
- ডেটা-সংযোগ অপরিবর্তিত: প্যানেল ও সাইট একই Supabase (`swjlannnkyjmvwfzhmpp`) — সাইট প্রতি রিকোয়েস্টে `job_circulars` পড়ে, তাই প্যানেলে সেভ/পাবলিশ করা সার্কুলার রিলোডেই সাইটে আসে।
- সাইটের `SUPABASE_SERVICE_ROLE_KEY` ২০২৬-১২-১৮ তারিখে নতুন করে বসানো হয়েছে এবং প্রোডাকশন রিডিপ্লয় (`dpl_6ztCq…`) হয়েছে — এর আগে key কাজ না করায় সাইট ডেমো ডেটা (৬টি) দেখাচ্ছিল।
