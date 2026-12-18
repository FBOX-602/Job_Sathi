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
