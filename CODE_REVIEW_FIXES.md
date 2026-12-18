# Job Sathi — Remediation Report

> **Superseded in part — read `AUDIT_REPORT.md` alongside this document.**
> A second-pass audit (same day) re-checked every claim below against the schema rather than the fakes.
> It found **six defects in this remediation** that the 80 passing tests could not see — including a
> release-blocking foreign-key ordering bug in promo redemption, a per-phone limit that any reformatted
> number bypassed, and an account-deletion path that could leave a half-deleted account with a working
> login. All of them are now fixed and covered by mutation-verified regression tests (see §11).
> Rows below marked **(corrected)** were over-stated in the first pass.

Companion to `CODE_REVIEW.md`. Every finding below is mapped to what was actually changed, and every
test result quoted here was executed in this workspace on 2026-12-18.

**Verdict up front:** all Critical and High findings are fixed in code; the database-side controls ship
as one additive migration that must be applied for full effect (see §8). Nothing was deployed and no
customer data was touched.

---

## 1. Summary of fixed issues

### Critical

| ID | Finding | Status | What changed |
|---|---|---|---|
| C1 | Browser-generated order IDs, upsert overwrote existing orders | **FIXED** | `lib/orderId.js` generates `JS-YYYY-<10 hex>` from `crypto.randomBytes`. `lib/orders.js` is insert-only (never upsert), retries on ID collision, returns **409** for duplicate TrxID, and honours `Idempotency-Key` (replay → **200** with the original order). *Correction:* the browser generated a **new** key on every click, so the server-side replay protection was unreachable; the client now holds one key per checkout and rotates it only after success. DB adds `idempotency_key` + unique indexes. |
| C2 | Client-controlled pricing | **FIXED** | `lib/pricing.js` derives every fee from `job_circulars` / `service_packages`; unknown/inactive items and invalid services are rejected; all client `amount`/`fee` fallbacks removed. Verified by tests that post `fee:1, amount:1` and still get ৳248 / ৳499. |
| C3 | Unauthenticated, unthrottled order creation; raw DB/Google errors | **FIXED (corrected)** | Orders require a session by default (`REQUIRE_AUTH_FOR_ORDERS`, with an explicit guest escape hatch), layered rate limits (per user/IP, plus per-user pending cap and per-phone daily cap), origin check on mutations, generic client errors + `requestId`, and detailed server-side logging. *Corrections from the audit:* the per-phone cap compared raw strings and was bypassable by reformatting the number (now canonicalised in `normalizePhone`); the origin guard rejected same-origin POSTs on any host missing from `ALLOWED_ORIGIN` (now accepts the request's own origin, including `x-forwarded-*` proxies); the promo path still returned raw driver text (now generic, `23505` → `already_redeemed`). |
| C4 | GET mutated orders from Google Sheets; no admin auth | **FIXED** | `GET /api/orders` is read-only. Status changes happen through `/api/admin/*` behind `requireAdmin` (ADMIN_EMAILS or `admin_users` table). Sheet import is `POST /api/admin/sheets/sync`, header-validated, and every change writes `admin_activity_logs`. |

### High

| ID | Finding | Status | What changed |
|---|---|---|---|
| H1 | Notifications rendered blank | **FIXED** | `lib/notifications.js` emits canonical `title`/`message`/`order_id` **plus** legacy aliases, so old and new clients agree. `public/js/shared.js` normalises in the browser; `renderNotifListInto` uses it. 5 unit tests cover the contract, including legacy-shaped rows. |
| H2 | `official_url` exposed via RLS | **FIXED (migration)** | Migration revokes table-level `SELECT` on `job_circulars` and re-grants an explicit column list that excludes `official_url`. Same treatment for `service_reviews` (drops `user_id` from anon reads). |
| H3 | Promo limits consumed by unpaid orders; non-atomic | **FIXED (corrected — was broken)** | New `promo_redemptions` table + `redeem_promo_code()` Postgres function does the limit check and `used_count` increment in one statement, enforces one redemption per user, and `release_promo_redemption()` rolls back on failure. Endpoint and order path both validate server-side. *Correction:* redemption originally ran **before** the order row was inserted, so `promo_redemptions.order_id → payment_orders(order_id)` failed with `23503` on every promo checkout. Redemption now happens after a successful insert; an unusable code deletes the fresh order and returns `400` with no application rows, notifications or discount. |
| H4 | Credentials revealed on a plain token forever | **FIXED** | Two-step flow: `POST …/credentials/reveal-token` issues a 120 s single-use token (owner-bound, in-memory store); `GET …/credentials?token=` consumes it. Every issuance/success/failure writes `credential_access_logs`, and both routes are rate limited (10/hour/user). AES-256-GCM retained. |
| H5 | Real project identifiers committed; hardcoded fallbacks | **FIXED** | `.env.example` is placeholders only; hardcoded Supabase URL/key and Sheet ID removed from code. `lib/config.js` validates at boot (`assertConfig`) and fails fast in production. Every variable is documented. |
| H6 | PII with no policy, consent, retention or deletion | **FIXED** | New `privacy.html` + `terms.html` (linked in every footer), consent checkbox with `consent_at`/`consent_policy_version` persisted, NID/DOB/education/address no longer written to `localStorage` (`stripSensitiveProfile`), self-service `DELETE /api/account`, per-document delete, and upload quotas. *Correction:* deletion destroyed profile/document rows before the irreversible `auth.admin.deleteUser`, so a failure left a half-deleted account with a working login; the login is now deleted first and the request aborts with no row loss if it fails. |
| H7 | Reviews auto-approved to the public site | **FIXED** | Inserts now use `is_approved: false` (also the new DB default) with a moderation endpoint; reviews require `payment_status='Verified'` **and** `work_status='Completed'`; submissions limited to 3/day/user. |

### Medium

| ID | Finding | Status | What changed |
|---|---|---|---|
| M1 | Duplicate TrxID check unreliable | **FIXED** | `normalizeTrxId()` uppercases and strips non-alphanumerics (kills ILIKE wildcards), exact-match lookup with `.limit(2)`, plus a conditional DB unique expression index. Conflicts are detected via `23505` and returned as 409. |
| M2 | Raw error leakage | **FIXED** | `lib/errors.js` central handler: operational errors pass a safe message; anything ≥500 becomes `Something went wrong` + `requestId`, details only in logs. Covered by a test that forces a DB failure. |
| M3 | Missing security headers | **FIXED** | Helmet with an explicit CSP (self-hosted scripts, Google Fonts, cdnjs for the invoice libs, Supabase connect-src), HSTS in production, `X-Frame-Options: DENY`, `Referrer-Policy`. File downloads additionally get `CSP: sandbox`. |
| M4 | Upload quota + ownership | **FIXED (corrected)** | `checkDocumentQuota()` enforces count and total bytes per user; `order_id` linkage must reference an order the caller owns. *Correction:* the quota also counted `profile_photo`, so a user at the limit could never replace their avatar — photo replacements now bypass the count check while still being size/type validated. |
| M5 | Application-code collisions silently dropped | **FIXED** | Uses `next_application_code()` sequence when available, crypto-random suffix otherwise, retries once on `app_code` conflict, and logs failures instead of ignoring them. |
| M6 | Obsolete Google Forms pipeline | **FIXED** | Removed the `GOOGLE_FORM_CONFIG` block, the `no-cors` PII POST and the "open prefilled form" link. Orders go only through `/api/orders`. |
| M7 | Fragile Sheet mapping | **FIXED** | `validateHeaders()` compares the live header row with the expected contract; a mismatch aborts the import with `409` and an audit entry instead of shifting statuses. |
| M8 | Unescaped HTML in document list | **FIXED** | `escText()` applied to `file_name` and the slot label. |
| M9 | No boot validation / health / bind address | **FIXED** | Startup validation with clear errors, `GET /api/healthz`, graceful SIGTERM/SIGINT shutdown, `HOST` configurable and defaults to `0.0.0.0`. |
| M10 | localStorage/cloud order divergence | **FIXED (corrected)** | Local order history is written only for guests; signed-in users read exclusively from the API. *Correction:* the service checkout never adopted the server-issued order id (unlike the job checkout) and `submittedOrderId` was declared without `let` — a hard `SyntaxError` for the whole script. Both fixed; the receipt/WAText also adopt the server's authoritative amount. |

### Low / quality

| ID | Finding | Status | What changed |
|---|---|---|---|
| L1 | Oversized `server.js` | **FIXED** | `server.js` is now a ~50-line bootstrap; wiring lives in `app.js`, endpoints in `routes/{public,account,order,admin}Routes.js`, domain logic in 16 focused `lib/` modules. |
| L2 | Stale README | **FIXED** | Rewritten: architecture, setup, env table, API reference, testing, deployment, limitations. |
| L3 | No tests / lint / CI | **FIXED (corrected)** | **96** `node:test` tests (80 first pass + 16 second-pass security regressions, all mutation-verified), ESLint 9 flat config (clean), Prettier config, GitHub Actions (lint + unit + integration + syntax + migration safety on Node 20/22). *Correction:* `test:integration` did not include the new regression file, so CI would not have run them — fixed. |
| L4 | Accessibility | **PARTIALLY FIXED** | Added Tab focus containment for open modals and `document.documentElement.lang` follows the language toggle (already present, now verified). Full screen-reader audit and focus restoration on close remain outstanding. |
| L5 | Housekeeping | **FIXED** | `.gitignore` hardened (`.env.*`, keys, caches), `engines.node >= 20`, `dev`/`test`/`lint`/`format` scripts. |
| L6 | Pricing/legal clarity | **PARTIALLY FIXED** | `terms.html` now states explicitly that this is a support service (not a government body, no job guarantee), itemises fees (service fee ≠ portal fee), and describes refunds, TrxID reuse and false-information consequences. Final wording still needs your legal review. |

---

## 2. Modified / created files

**Created**
```
app.js                     express app factory (helmet, CORS, routes, static allowlist, errors)
lib/config.js              env loading + validation, no hardcoded production values
lib/logger.js              structured logging with redaction
lib/errors.js              AppError, request context, central error handler
lib/auth.js                requireAuth / optionalAuth / requireAdmin / same-origin guard
lib/supabase.js            service-role client factory
lib/validation.js          string/int/trx/phone/uuid/idempotency/filename/escape helpers
lib/orderId.js             crypto order ids + application codes
lib/pricing.js             DB-only pricing
lib/promo.js               discount maths + atomic redemption
lib/orders.js              order creation, limits, apps, notifications, sheet mirror
lib/uploads.js             upload rules, magic bytes, quotas rules, slots
lib/profile.js             provisioning, client codes, quota checks
lib/notifications.js       canonical notification serializer
lib/audit.js               admin / credential / sheet audit writers
lib/catalog.js             public projections (no official_url)
lib/revealTokens.js        single-use credential reveal tokens
lib/rateLimit.js           fixed-window limiter + swappable store
routes/publicRoutes.js     public-config, health, jobs, services, reviews
routes/accountRoutes.js    me, profile, documents, dashboard, notifications, reviews, deletion
routes/orderRoutes.js      orders, promo validation, credential reveal
routes/adminRoutes.js      order/application/review moderation, sheet sync, audit
public/js/shared.js        notification contract + escaping + PII stripping (UMD, tested)
public/privacy.html        privacy policy (bilingual)
public/terms.html          terms of service (bilingual)
supabase/migrations/20261204000001_security_hardening.sql
tests/unit.test.js         tests/shared.browser.test.js
tests/api.integration.test.js
tests/helpers/fakeSupabase.js
eslint.config.js  .prettierrc  .github/workflows/ci.yml  CODE_REVIEW_FIXES.md
```

**Modified**
```
server.js                  now a thin bootstrap (was 1,529 lines of mixed concerns)
lib/driveStorage.js        config injection, no env reads scattered around
lib/sheetsStorage.js       header validation, no hardcoded Sheet ID, read-only import
lib/credentialCrypto.js    stricter key handling, config injection
public/script.js           notifications, escaping, auth-gated checkout, server order ids,
                           reveal tokens, idempotency keys, PII-free storage, consent, focus trap,
                           Google Forms pipeline removed
public/{index,jobs,services,profile,faq,how-it-works}.html   shared.js, legal links, consent + delete UI
package.json .env.example .gitignore README.md
```

**Deleted:** none.

---


**Added by the second-pass audit (2026-12-18):**

| File | Change |
| --- | --- |
| `tests/security.regression.test.js` | New — 16 regression tests, each pinpointing an audited defect |
| `lib/validation.js` | `normalizePhone()` canonicalises `+880…` / `880…` / `1XXXXXXXXX` to `01XXXXXXXXX` so phone caps cannot be bypassed by reformatting |
| `lib/orders.js` | Promo redemption moved after the order insert, with rollback + amount reconciliation; phone cap compares canonical values |
| `lib/promo.js` | No raw driver text to clients; `23505` → `already_redeemed` |
| `lib/auth.js` | New `requestOrigin()`; same-origin requests accepted on proxied/custom hosts |
| `routes/accountRoutes.js` | Deletion order inverted (login last, abort before row loss); profile-photo quota exemption |
| `public/script.js` | `let submittedOrderId` (was a fatal SyntaxError), service checkout adopts server id, stable idempotency key per checkout, server-authoritative amounts |
| `public/*.html` (8 files) | Cache buster bumped to `?v=20261218a` so clients cannot keep running the old script |
| `package.json` | `test:integration` now includes the regression file |
| `tests/unit.test.js` | Phone-normalisation assertions extended |
| `CODE_REVIEW.md` | Production Supabase URL redacted |
| `AUDIT_REPORT.md` | New — the audit itself |

## 3. Database migrations

`supabase/migrations/20261204000001_security_hardening.sql` — additive only, idempotent:

1. `profiles.consent_at`, `profiles.consent_policy_version`
2. `payment_orders.idempotency_key` + unique indexes (user and guest scopes)
3. Conditional unique index on normalised `trx_id` (**skipped with a NOTICE if historical duplicates exist** — never fails the run)
4. `promo_redemptions` (+ unique order / per-user indexes, RLS on)
5. `admin_users` (RLS on, no policies → service role only)
6. `credential_access_logs` (RLS on)
7. `service_reviews.is_approved` default → `false`
8. `redeem_promo_code()`, `release_promo_redemption()`, `next_client_code()`, `next_application_code()` (SECURITY DEFINER, `search_path` pinned, EXECUTE revoked from `anon`/`authenticated`)
9. Column-level grants on `job_circulars` and `service_reviews`

No table, row, or column is dropped; no existing value is rewritten. A rollback block is documented at
the top of the file.

---

## 4. Security improvements (net effect)

- Order identity and pricing are entirely server-authoritative; replay and duplicate-payment paths are explicit (`200` idempotent, `409` duplicate TrxID).
- Every privileged action requires authentication **and** an admin allowlist, and is audited.
- Public API surface is minimal and explicitly projected (no `official_url`, no `user_id` in public reviews).
- Credentials are encrypted at rest and gated behind a single-use, owner-bound, TTL token with an audit trail.
- PII minimisation: no NID/DOB/address in `localStorage`; consent recorded; deletion paths for documents and accounts.
- Error responses are uniform; internals never reach clients.
- Uploads validated on size, MIME, extension and magic bytes, quota-limited, and served with a `sandbox` CSP.

---

## 5. Tests executed (actual results)

```
$ npm run lint
✖ 0 problems   → clean

$ npm test                      # node --test "tests/*.test.js"
# tests 96
# pass 96
# fail 0

$ npm run test:unit             # 39 + 5
# pass 44  fail 0

$ npm run test:integration      # real Express app on an ephemeral port + in-memory fakes
# pass 52  fail 0    → api.integration.test.js 36 + security.regression.test.js 16
```

Second-pass audit (see `AUDIT_REPORT.md` §2) — each fix was mutation-tested: the bug was
re-introduced, the new test was confirmed to fail, the fix was restored and the test re-run.

| Mutation re-introduced | Tests that failed | After restore |
| --- | --- | --- |
| Promo redeemed against a non-persisted order id | 2 (FK ordering, rollback) | 16/16 pass |
| `normalizePhone` without `880`/`0` canonicalisation | 1 (phone cap) | 16/16 pass |
| Same-origin allowance removed from `requireSameOrigin` | 2 (same-origin, proxy) | 16/16 pass |

Coverage highlights (all executed):

| Requirement | Test(s) |
|---|---|
| Authentication & authorisation | orders require auth (401), admin rejects normal users (403), anonymous admin (401), credential token bound to owner |
| Order creation & duplicate prevention | server-issued id format, insert-only (second user cannot take over an order), idempotent replay returns the same order, duplicate TrxID → 409 |
| Server-side pricing | client `fee:1/amount:1` ignored (৳248 job bundle, ৳499 service), unknown/inactive items rejected, zero-fee circular uses server default |
| Promo validation & redemption | percent/fixed maths, min amount, expiry, exhaustion, `already_redeemed`, rate-limited endpoint, discount applied to the stored order |
| Upload security | spoofed PDF (HTML body) rejected, valid PDF accepted, foreign `order_id` rejected, slot limits clamped |
| Notification rendering | server serializer (canonical + legacy rows) and browser normaliser both covered |
| Google Sheets sync | mirror failure does not fail the order (`sheet_sync_status='failed'`), success recorded, admin sync blocked on header mismatch (409), success audited |
| Error masking | forced DB failure returns generic message + `requestId`, no driver text |
| Static surface | `.env`, `server.js`, `lib/*`, migrations, `package.json` → 404; legal pages and `/js/shared.js` → 200 |
| Security headers / CORS | CSP, nosniff, frame-deny present; only allowlisted origins reflected |

**Live smoke test** (server booted on `0.0.0.0:3000`):

```
GET /api/healthz  → 200 {"status":"ok","checks":{"supabase":true,"drive":false,"sheets":false,"credentialVault":true}}
GET /            → 200   /privacy.html → 200   /terms.html → 200   /js/shared.js → 200
GET /.env        → 404   /server.js → 404       /lib/config.js → 404
POST /api/orders (no token) → 401 invalid_token + requestId
SIGTERM → "shutting down gracefully…"
```

**Not executed (documented limitation):** no live Supabase, Google Drive or Google Sheets credentials
exist in this environment, so those integrations were exercised only through fakes and unit tests. The
SQL migration was **not** run against a Postgres instance — there is no database available here.
No browser E2E run was possible.

---

## 6. Remaining unresolved issues

| Item | Status | Notes |
|---|---|---|
| Migration not applied to a real database | **NEEDS MANUAL ACTION** | Apply in filename order; the TrxID unique index may be skipped if historical duplicates exist (check the NOTICE, resolve, re-run the statement). The audit adds: run the two checkout flows against staging — the promo FK path was broken in code and only a real database can confirm the fix. |
| Never exercised against live Supabase / Drive / Sheets | **NEEDS MANUAL ACTION** | All server-side behaviour is verified against in-memory fakes. Fakes do not enforce FKs or RLS — this is exactly how the promo-FK bug survived the first pass. |
| No browser end-to-end run | **NOT VERIFIED** | `script.js` is syntax-checked and its shared helpers are unit-tested; the checkout flows were not clicked through in a real browser (no Chromium offline). Manual click-through required. |
| Node 20 CI leg | **UNVERIFIED** | Local verification ran on Node 22 only. |
| Admin allowlist seeding | **NEEDS MANUAL ACTION** | Set `ADMIN_EMAILS` and/or insert rows into `admin_users`. |
| Google OAuth / Sheet ID for the deployment | **NEEDS MANUAL ACTION** | `npm run drive-auth`, then `GOOGLE_SHEET_ID` if the mirror is enabled. |
| Rate limits and reveal tokens are per-instance | **PARTIALLY FIXED** | Correct for a single instance; multi-instance needs a shared store (interface ready in `lib/rateLimit.js`, documented). |
| Invoice libs from cdnjs | **NOT FIXED** | Allowlisted in CSP; vendoring jsPDF/html2canvas locally is the remaining hardening step. |
| `POST /api/orders` guest mode | **PARTIALLY FIXED** | Off by default; if enabled, limits are stricter but there is no captcha. |
| Accessibility audit | **PARTIALLY FIXED** | Focus trap + `lang` done; focus restoration, ARIA live regions for status updates and a screen-reader pass remain. |
| Terms/legal wording | **NEEDS MANUAL ACTION** | Draft is accurate about the service model; needs your legal review. |
| Unused i18n key `openPrefilledFormBtn` | **NOT FIXED** | Harmless leftover in the copy table; remove when convenient. |
| `google-apps-script/Code.gs` | **NOT FIXED** | The legacy Forms/Sheets setup script is untouched (no longer called by the app). Keep for reference or delete deliberately. |

---

## 7. Required environment variable changes

New or newly meaningful (see `.env.example` for the full table):

```
CREDENTIAL_ENCRYPTION_KEY=          # 64 hex chars — now required in production
ADMIN_EMAILS=                       # required for /api/admin/*
HOST=0.0.0.0                        # was hardcoded to 127.0.0.1
REQUIRE_AUTH_FOR_ORDERS=true        # new: default rejects anonymous orders
MAX_PENDING_ORDERS_PER_USER=10
MAX_ORDERS_PER_PHONE_PER_DAY=5
MAX_ITEMS_PER_ORDER=20
MAX_DOCUMENTS_PER_USER=40
MAX_DOCUMENT_MB_PER_USER=200
RATE_LIMIT_ENABLED=true
RATE_LIMIT_TRUST_FORWARDED_FOR=true
CREDENTIAL_REVEAL_TTL_SECONDS=120
PRIVACY_POLICY_VERSION=2026-12-18
LOG_LEVEL=info
ENABLE_GOOGLE_SHEETS=false          # now documented (code already required it)
GOOGLE_SHEET_TAB=Payment Submissions
```

Removed as hardcoded fallbacks (must now be set explicitly): real `SUPABASE_URL`,
`SUPABASE_ANON_KEY` and the Google Sheet ID.

---

## 8. Manual setup instructions

```bash
# 1. Environment
cp .env.example .env    # fill in every value; generate the vault key:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 2. Database (additive, idempotent, in filename order)
supabase db push        # or paste each migration into the SQL editor, oldest first
# then grant yourself admin:
#   insert into public.admin_users (user_id, email)
#   select id, email from auth.users where email = 'you@example.com'
#   on conflict (user_id) do nothing;

# 3. Google Drive (uploads)
npm run drive-auth

# 4. Verify
npm ci && npm run lint && npm test
npm start               # http://localhost:3000
curl -s localhost:3000/api/healthz
```

Smoke checklist after deploy: sign in → profile save shows the consent requirement → upload a document
→ place an order (confirm the ID shown came from the server) → submit an order twice (second returns the
same order) → reveal credentials (second use of the token fails) → admin panel updates a status and it
appears in `/api/admin/audit`.

---

## 9. Deployment considerations

- **Breaking-ish changes:** anonymous order submission is now rejected unless `REQUIRE_AUTH_FOR_ORDERS=false`;
  the frontend shows a sign-in gate in checkout. Order IDs now come from the server (`JS-YYYY-<10 hex>`),
  so any external tooling that parsed the old 4-digit format needs updating.
- `GET /api/orders` no longer imports Sheet statuses. Schedule `POST /api/admin/sheets/sync` (cron with an
  admin token, or trigger manually) if you rely on the Sheet workflow.
- Production requires `SUPABASE_SERVICE_ROLE_KEY`, `CREDENTIAL_ENCRYPTION_KEY` and `ADMIN_EMAILS`; the
  server exits at boot otherwise.
- Bind `0.0.0.0` behind a proxy with TLS; `TRUST_PROXY=true` for correct client IPs in rate limiting.
- Vercel: the exported app works unchanged; `vercel.json` already includes `public/**`.
- Run the migration **before** deploying the new code, or the new columns/RPCs will be missing (the code
  degrades gracefully by design, but promo atomicity and idempotency need the migration).

---

## 10. Known limitations

1. No live integration run against Supabase/Google — credentials unavailable here. Fakes cover behaviour,
   not provider quirks.
2. In-process rate limiting and reveal-token storage assume a single instance.
3. No E2E browser tests; UI changes were verified by static checks, syntax checks, HTTP smoke tests and
   the shared-module unit tests.
4. The Sheet mirror remains a manual-import workflow; it is not real-time.
5. Prettier is configured but the existing `script.js` / `style.css` were not reformatted wholesale (to keep
   this diff reviewable); run `npm run format` when you are ready for that churn.
6. `google-apps-script/Code.gs` is left in place but unused; decide whether to archive it.

---

## 11. Second-pass audit (2026-12-18)

A pre-commit audit re-checked this report against the schema instead of the fakes. Full detail in
`AUDIT_REPORT.md`. Summary of what it found **in the remediation itself**:

| # | Severity | Defect | Status |
| --- | --- | --- | --- |
| 1 | **Critical** | Promo redemption ran before the order row existed → `promo_redemptions.order_id` FK violated → every promo checkout failed with `23503` | **FIXED** — redemption after insert, rollback on failure, amount reconciled; 2 tests, mutation-verified |
| 2 | High | Per-phone daily cap bypassed by reformatting the number (`+880…` ≠ `01…`) | **FIXED** — canonical `normalizePhone`; mutation-verified |
| 3 | High | `requireSameOrigin` rejected same-origin POSTs on any host not in `ALLOWED_ORIGIN` (preview proxies, custom domains) → 403 on every mutation | **FIXED** — `requestOrigin()` fallback; 3 tests, mutation-verified |
| 4 | Medium | Promo error path returned raw database text | **FIXED** |
| 5 | Medium | Account deletion destroyed rows before the irreversible auth deletion → half-deleted account with a working login | **FIXED** — order inverted, abort before row loss; 3 tests |
| 6 | Medium | `submittedOrderId` declared without `let` → `SyntaxError` killing all client JS | **FIXED** — `node --check` clean |
| 7 | Medium | Service checkout never adopted the server order id | **FIXED** |
| 8 | Medium | Idempotency key regenerated per click, defeating replay protection | **FIXED** — one key per checkout, rotated on success; test proves 3 replays → 1 order |
| 9 | Medium | Stale cache-buster meant users kept the old script | **FIXED** — `?v=20261218a` |
| 10 | Low | Profile-photo replacement blocked by the document quota | **FIXED** |
| 11 | Low | Receipt/WhatsApp showed the browser's price after server repricing | **FIXED** — server amount adopted |
| 12 | Low | CI did not run the new regression tests | **FIXED** — `test:integration` glob widened |
| 13 | Low | Production project ref committed in the review doc | **FIXED** — redacted |

Re-run after the fixes: `npm test` → **96 pass / 0 fail**; `npm run lint` → clean; `node --check` on
`server.js`, `app.js`, `public/script.js`, `public/js/shared.js` → clean; live smoke
`/api/healthz` 200, `/`, `/privacy.html`, `/terms.html`, `/js/shared.js` 200, `/.env` and `/server.js`
404, unauthenticated `POST /api/orders` 401.

**Verdict: safe to commit; not safe to deploy** until the staging migration, the promo checkout and the
browser click-through in `AUDIT_REPORT.md` §5 are done.
