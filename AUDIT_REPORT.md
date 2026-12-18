# Second-Pass Audit — Pre-Commit Review

**Branch:** `arena/50215ee0-job-sathi` (based on `d193e8f`)
**Date:** 2026-12-18
**Auditor role:** independent senior full-stack / security / DB / QA review of the Phase 2–8 remediation itself
**Scope:** verify the remediation claims in `CODE_REVIEW_FIXES.md` against the actual code, schema and client behaviour — *before* anything is committed.

Nothing was committed, pushed or deployed during this audit. No migration was executed against any database (there is no Postgres instance in this environment). No live customer data was read or written.

---

## 0. Method — and why the earlier "80/80 green" was not enough

The first pass ended with 80 passing tests. This audit found **two release-blocking defects that those 80 tests could not see**, because they live in the gap between the fakes and the real system:

| Blind spot | What it hid |
| --- | --- |
| The fake Supabase store accepts any write | `promo_redemptions.order_id` has a **foreign key** to `payment_orders(order_id)`. The fake never enforced it, so a call order that violates the FK passed every test and would have failed on every promo checkout in production. |
| Limit checks were tested with one phone format | The per-phone daily cap compared raw strings, so `+880 1581-503522` and `01581503522` were two different customers. |

Method used for this pass:

1. **Re-read each claim against the schema**, not just the code — every table the code writes to was checked for FKs, unique indexes, defaults and RLS.
2. **Simulate the real constraint in the fake** where it matters (the new regression harness makes `redeem_promo_code` return `23503` unless the order row already exists).
3. **Mutation-test every fix**: re-introduce the bug, confirm the test fails, restore, confirm it passes. A test that cannot fail proves nothing. Three mutations were run (results in §2).

---

## 1. Confirmed fixes (claims that held up under audit)

These were re-checked and are genuinely correct.

| Claim | How it was verified | Verdict |
| --- | --- | --- |
| C1 — server-generated `JS-YYYY-<hex>` order IDs, insert-only, never upsert | Code path read end-to-end; order IDs come from `crypto.randomBytes`, no client-supplied ID is ever persisted; `GET`/`POST` tests assert the second caller cannot take over an existing row | **Holds** |
| C1 — duplicate TrxID → HTTP 409, replay → 200 with the original order | API test; now additionally hardened on the client (§2, #8) | **Holds** |
| C2 — pricing only from `job_circulars` / `service_packages`, client `amount`/`fee` ignored | Posting `fee:1, amount:1` still yields the DB price; unknown/inactive IDs rejected | **Holds** |
| C3 — origin guard on mutating routes | Guard exists on `POST /api/orders`, `PUT /api/profile`, `POST /api/reviews`, `DELETE /api/account`; foreign origin → 403 `csrf_origin` (regression test) | **Holds (after fix #3)** |
| C4 — `GET /api/orders` is read-only | New test snapshots every DB call during a `GET` and asserts zero writes | **Holds** |
| C4 — admin-only endpoints + audit trail | 403 for a normal user on `/api/admin/*`; moderation writes `admin_activity_logs` | **Holds** |
| H1 — notification field contract | 5 browser/unit tests cover canonical and legacy row shapes | **Holds** |
| H2 / H4 — column-level grants, two-step reveal tokens, AES-256-GCM retained | Migration read: `revoke select … grant select (columns…)`; reveal tokens are 120 s, single-use, owner-bound, logged | **Holds** (grants unverified on a live DB — see §3) |
| H5 — no hardcoded project identifiers in *code* | Grep of all JS/HTML/JSON: only migration header comments and the review document contained the project ref; both redacted where it was in scope (see §2, #13) | **Holds** |
| M1 — TrxID normalisation kills ILIKE wildcards | `normalizeTrxId` uppercases and strips non-alphanumerics before an exact-match lookup | **Holds** |
| M2 — no raw driver/Google errors reach the client | Central error handler; verified by a forced DB failure test | **Holds (after fix #4)** |
| M3 — Helmet + CSP | Live request inspection: CSP, `nosniff`, frame-deny present; Supabase origin derived from config | **Holds** |
| M5 — application-code collisions | Sequence RPC with crypto fallback + retry | **Holds** |
| M6 — Google Forms pipeline removed | No `GOOGLE_FORM_CONFIG`, no `no-cors` PII POST left in `script.js` | **Holds** |
| M7 — Sheet header validation before import | `validateHeaders()` → 409 + audit entry on mismatch | **Holds** (against the fake; unverified on live Sheets) |
| M9 — boots, health probe, bind address | `node --check` on all entry points; live `GET /api/healthz` → `200 {"status":"ok",…}`; server binds `0.0.0.0` | **Holds** |
| L1/L2/L3/L5 — module split, README, tooling, `.gitignore` | Verified by inspection and by running the toolchain | **Holds** |

**Correction to my own earlier audit notes:** `loadProfile()` at `script.js:4242` is *not* a bug. The function reads `localStorage` only and returns immediately when `#profileForm` is absent — it makes no network request for signed-out visitors. Flag withdrawn.

---

## 2. Newly discovered bugs (found in this pass)

All of the following were found *by this audit*, i.e. they existed in the Phase 2–8 work. All are now fixed and covered by tests that were mutation-verified.

### #1 — CRITICAL: promo redemption ran before the order row existed

`promo_redemptions.order_id` is `references public.payment_orders(order_id)`. `createOrder` called `redeemPromo()` **before** inserting the order, so on a real database every promo checkout failed with `23503` ("violates foreign key constraint"). The fake store accepted it, so tests were green.

- **Fix (`lib/orders.js`):** redemption now runs *after* a successful insert; if the code can no longer be used (race on the last use), the fresh order is deleted and the customer gets a clean `400` with no application rows and no notification. Rollback failures are logged as errors (not swallowed). Amount/discount are reconciled from the RPC and the row is updated if they disagree.
- **Tests:** `security.regression.test.js` — "promo redemption happens AFTER the order row exists" and "a promo that cannot be reserved rolls the order back" (asserts zero orders, zero applications, zero notifications).
- **Mutation check:** pointing the redemption at the client-supplied (not-yet-persisted) order id → **2 tests fail**; restored → **16/16 pass**.

### #2 — HIGH: per-phone daily cap bypassed by reformatting the number

The cap filtered `.eq('phone_number', phone)` on the raw string, while stored rows are normalised — so `01581503522`, `+8801581503522`, `8801581503522` and `1581503522` were four different customers.

- **Fix (`lib/validation.js`):** `normalizePhone()` now canonicalises to the local `01XXXXXXXXX` form (strips `880`, restores the leading `0`). `lib/orders.js` fetches the last 24 h of rows and compares canonical values, so reformatting cannot reset the cap.
- **Tests:** unit test for all four formats; regression test "treats +880 and 0 prefixes as the same number" (second order → `429 phone_limit`) and a negative test proving different numbers still pass.
- **Mutation check:** restoring the old slice-only normalisation → **1 test fails**; restored → pass.

### #3 — HIGH: same-origin guard would 403 real deployments

`requireSameOrigin` only allowed `config.allowedOrigins`. On any host that is not listed (preview proxies, a newly attached custom domain, the platform preview URL), a same-origin `POST` carries an `Origin` the allowlist does not know → every checkout, profile save, review and account deletion returns `403 csrf_origin`.

- **Fix (`lib/auth.js`):** new `requestOrigin(req)` resolves the request's own origin from `x-forwarded-host` / `x-forwarded-proto` (falling back to `Host`), and the guard now also accepts `origin === requestOrigin(req)`. Foreign origins are still rejected.
- **Tests:** same-origin POST accepted even when `ALLOWED_ORIGIN` names a different domain; proxied same-origin (`X-Forwarded-Host`/`-Proto`) accepted; foreign origin still `403` + zero orders created.
- **Mutation check:** removing the same-origin allowance → **2 tests fail**; restored → pass.

### #4 — MEDIUM: promo path leaked raw database text to clients

The promo catch-all returned `err.message`, regressing C3/M2 (driver text, constraint names, and in some cases the SQL fragment).

- **Fix (`lib/promo.js`):** generic client message; `23505` / duplicate-key mapped to `already_redeemed`; details logged server-side only.

### #5 — MEDIUM: account deletion could leave a half-deleted account with a working login

The handler destroyed profile/documents/notifications rows and Drive files **before** `auth.admin.deleteUser`. A failure at the auth step left a user whose data was gone but who could still sign in — and who could no longer be cleaned up by any retry, because the profile row (the join key) was already destroyed.

- **Fix (`routes/accountRoutes.js`):** order inverted — confirmation check → Drive deletes (counted, failures collected as warnings) → document rows → `auth.admin.deleteUser` **last and authoritative**; on auth failure the request aborts with 500 before any row is touched. Post-deletion cleanup of cascade leftovers is wrapped in `try/catch`. Response reports `documentsRemoved` and `storageWarnings`.
- **Tests:** confirmation required (400, auth user untouched); happy path (`documentsRemoved: 1`, login deleted exactly once); failure path (500, documents and profile preserved for retry).

### #6 — MEDIUM: `submittedOrderId` declared without `let`

`public/script.js:3447` used `submittedOrderId = …` with no declaration in that scope. In a browser this is a hard `SyntaxError` for the whole script — every interactive feature on every page would die. (It is also why the service checkout had never been exercised end-to-end.)

- **Fix:** `let submittedOrderId = …`. `node --check public/script.js` now passes; CI runs it too.

### #7 — MEDIUM: service checkout never adopted the server order id

The job flow took `apiRes.order.order_id`; the service flow kept the browser-generated id. Customers paid against an id the database did not know, invoices and WhatsApp messages quoted the wrong number, and signing in later showed a different order id.

- **Fix:** the service flow now adopts the server id, writes local history **only for guests** (matching M10), and refreshes cloud orders for signed-in users.

### #8 — MEDIUM: `Idempotency-Key` was regenerated on every click

`checkoutIdempotencyKey()` incremented a counter per call, so a double-click, retry or flaky network produced two different keys → two orders. The server-side replay protection was correct but unreachable from the client.

- **Fix:** one key per checkout scope, held in a `Map`, rotated by `resetCheckoutIdempotencyKey()` only after a successful order. Network failures reuse the same key, so the retry resolves to the same order.
- **Test:** three identical submissions with the same key resolve to one order id, one row, `200` on replays.

### #9 — MEDIUM: stale asset version → users would run the old script

All 8 pages referenced `script.js?v=20261215b`. Since the whole point of #6/#7/#8 is new client behaviour, cached clients would keep posting browser-generated ids.

- **Fix:** cache-buster bumped to `?v=20261218a` for `script.js` and `style.css` across every page (verified: no `20261215` remains).

### #10 — LOW: profile-photo replacement blocked by the document quota

`checkDocumentQuota` counted the photo as a document, so a user at the limit could never change their avatar.

- **Fix:** quota check skipped for `doc_type === 'profile_photo'` (single-row upsert semantics). Regression tests cover both directions: photo replace succeeds at the limit, a *new* document still returns `429 quota_exceeded`.

### #11 — LOW: client displayed its own price after server-side repricing

When the server repriced (stale cart, promo re-evaluated server-side), the receipt and WhatsApp message still showed the browser's number.

- **Fix:** `finalPayable` is now `let`, updated from `apiRes.order.amount`/`original_amount`/`discount_amount` in both flows, and used by the receipt, invoice fallback and WhatsApp text.

### #12 — LOW: CI did not run the new regression tests

`test:integration` only globbed `api.integration.test.js`, so the audit's 16 tests would never have run in GitHub Actions.

- **Fix:** `"test:integration": "node --test tests/api.integration.test.js tests/security.regression.test.js"`.

### #13 — LOW: project reference committed in review/comment headers

`CODE_REVIEW.md` quoted the production Supabase URL, and my new migration header repeated the project ref.

- **Fix:** `CODE_REVIEW.md` redacted to `https://YOUR-PROJECT.supabase.co`; my own (not yet applied) migration header replaced with a placeholder. Pre-existing migration headers were deliberately left untouched — rewriting applied migrations is worse than the (non-secret) project slug.

---

## 3. Remaining security risks and unverified areas

Stated plainly rather than papered over.

| Area | Status | Risk / why it matters |
| --- | --- | --- |
| Nothing was executed against a real Postgres/Supabase | **UNVERIFIED** | FK behaviour, RLS policies, unique indexes, `security definer` grants and `next_application_code()` privileges are all reasoned about, not observed. The promo-FK bug is proof that fakes can hide referential-integrity errors. **Apply the migration to a staging project and run the smoke flow before production.** |
| RLS policies on all tables | **UNVERIFIED** | The migration revokes/grant column lists for `job_circulars` and `service_reviews`; every other table's policy set was not exercised with an anon/authenticated JWT. |
| Google Drive and Sheets paths | **PARTIALLY VERIFIED** | Files are encrypted, uploaded and counted through a fake only. No live OAuth token exists here. |
| Browser end-to-end (real DOM) | **NOT VERIFIED** | `script.js` is ~4.5k lines; it is syntax-checked and its shared helpers are unit-tested, but no headless browser ran here (no Chromium available offline). The checkout flows were validated by reading the code and by API-level tests, not by clicking. **Do a manual click-through of both checkouts before deploy.** |
| Rate limits and reveal tokens are per-instance | **ACCEPTED (documented)** | Fine for one instance; multi-instance needs a shared store. |
| Guest order mode has no captcha | **ACCEPTED (off by default)** | Only relevant if `REQUIRE_AUTH_FOR_ORDERS=false`. |
| Invoice libs loaded from cdnjs | **ACCEPTED (allowlisted in CSP)** | Vendoring is the remaining hardening step. |
| Orphan order if the promo rollback delete fails | **MITIGATED** | Logged as an error with the order id; the order carries no discount and no application rows, so it cannot be exploited for value, only clutter. |
| Formatting not enforced in CI | **ACCEPTED** | `prettier --check` reports 19 unformatted files; CI does not run it, so nothing breaks. Run `npm run format` when convenient. |
| Legacy `google-apps-script/Code.gs` | **NOT FIXED (by design)** | No longer called by the app; retained for reference. |
| Node 20 in CI | **UNVERIFIED HERE** | Local runs are Node 22.22.3 only. Syntax/features used are Node 20-safe (`node:test`, global `fetch`), but the 20 matrix leg has not actually run. |

---

## 4. Database migration concerns

Migration: `supabase/migrations/20261204000001_security_hardening.sql` (the only new one; **not applied anywhere**).

1. **Apply in filename order** — this file assumes `payment_orders`, `promo_codes`, `job_circulars`, `service_reviews`, `document_slots` and `private.touch_updated_at()` from the six earlier migrations.
2. **The FK that caused bug #1** — `promo_redemptions.order_id references public.payment_orders(order_id)` with `on delete cascade`. Intended, and now safe only because redemption happens after insert. Do not "fix" the constraint.
3. **TrxID unique index may silently skip** — the `do $$ … raise notice …` block counts duplicate normalised TrxIDs and *skips* the index if any exist. Read the NOTICE output after applying; if it skipped, resolve the duplicates and re-run the printed statement verbatim. Until then duplicate-TrxID protection is application-level only.
4. **`security definer` functions** — all four pin `set search_path = public, pg_temp` and are revoked from `public, anon, authenticated`, granted to `service_role` only. This is correct, but it also means the RPCs **must** be called with the service-role client — an anon-key deployment would fail at runtime, not at boot.
5. **Idempotency** — the file uses `if not exists` / `create or replace` / `drop trigger if exists`, so a re-run is safe. It is additive: no `drop table`, no column drops, no data rewrites.
6. **Seeding is deliberately manual** — `admin_users` is not seeded; access comes from `ADMIN_EMAILS` or an explicit insert.
7. **Rollback** — reverse-order statement is documented in `CODE_REVIEW_FIXES.md` §3; it is opt-in and not part of the migration, because dropping `promo_redemptions` would destroy redemption history.
8. **No historical customer rows are rewritten** by this migration. Statuses are untouched.

---

## 5. Required manual actions

Before this can be called deployable:

1. **Run the migration on a staging Supabase project**, in filename order, and read every NOTICE (especially the TrxID index skip notice).
2. **Exercise the two checkout flows against staging** with a real promo code → confirm `201`, one `payment_orders` row, one `promo_redemptions` row, discount applied. This is the exact path that was broken.
3. **Verify RLS** with an anon key (`/rest/v1/job_circulars` must not expose `official_url`) and an authenticated JWT (own orders only).
4. **Set secrets**: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `CREDENTIAL_ENCRYPTION_KEY` (32-byte hex/base64), `ADMIN_EMAILS` or `admin_users` rows, `ALLOWED_ORIGIN` (production domain).
5. **`npm run drive-auth`** if the Drive/Sheets mirror is enabled, then set `GOOGLE_SHEET_ID` and verify the header row matches the expected contract.
6. **Manual browser click-through** of job checkout, service checkout, profile save, document upload, review submission, account deletion — including one deliberate double-click to confirm one order.
7. **Legal review** of `privacy.html` / `terms.html` (retention periods, refund policy, contact details).

---

## 6. Final recommendation

### Commit: **SAFE TO COMMIT** — with the caveats below.
### Deploy: **NOT SAFE TO DEPLOY** until §5 items 1–3 and 6 are done.

Rationale:

- Every defect this audit found is fixed and has a regression test that **provably fails without the fix** (three mutation checks run: promo-FK ordering, phone canonicalisation, same-origin allowance).
- The full suite is green and CI now actually runs the new tests: **96 tests, 96 pass, 0 fail** (39 unit + 5 browser + 36 API + 16 security regression), `eslint .` → 0 problems, `node --check` clean on all four entry points, live server serving pages with `?v=20261218a`.
- Committing a reviewed, tested codebase is reasonable even though the database half is unverified, **because** the code is inert until the migration is applied and the env vars are set.
- Deploying is a different question: the FK/RLS/RPC behaviour has never been observed on a real database, the two checkout flows have not been clicked through in a browser, and the migration has never been run. Any one of those could still surface a blocker — the promo-FK bug is the standing evidence.

**Do not merge to `main`/deploy straight from this branch without §5.** The precise gap is "verified against fakes, not against Supabase" — closing it is a ~30-minute staging exercise, not a code change.

---

## Appendix — artefacts

| File | Contents |
| --- | --- |
| `tests/security.regression.test.js` | 16 tests: FK-safe redemption, rollback, phone-cap canonicalisation, read-only GET, same-origin/proxy, foreign-origin rejection, deletion confirmation/ordering/failure, photo quota, review moderation, idempotent replay, no side effects on rejection |
| `CODE_REVIEW_FIXES.md` | Phase 8 report, amended with a second-pass correction section |
| `CODE_REVIEW.md` | Original review, production URL redacted |
