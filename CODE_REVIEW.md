# Code Review — Job Sathi / "আমাদের আবেদন"

**Branch:** `arena/50215ee0-job-sathi` (base `d193e8f`)
**Scope:** every tracked file — `server.js`, `lib/`, `public/`, `supabase/migrations/`, `google-apps-script/`, `scripts/`, config, docs.
**Method:** full read-through, cross-checking the Express API against the SQL schema and the browser client; `node --check` on `server.js` and `public/script.js` (both pass); dependency versions verified to exist on npm. No runtime/integration test was executed.

**Overall:** this is a real, working product — not the frontend prototype the README still describes. The security fundamentals are better than average for this kind of app: service-role key stays server-side, RLS is on, uploads validate magic bytes, the credential vault uses AES-256-GCM with authenticated tags, filenames are sanitized, static serving is allowlisted, and `escText()` is used consistently. The problems are concentrated in **order identity, price trust, and the fact that the "admin panel" is an unauthenticated Google Sheet**.

---

## Severity summary

| # | Finding | Severity |
|---|---------|----------|
| C1 | Order IDs are guessable and collide; unauthenticated upsert overwrites existing orders | Critical |
| C2 | Client controls the payable amount in several paths | Critical |
| C3 | Order creation is unauthenticated with no rate limiting | Critical |
| C4 | Google Sheet is the de-facto admin console with no in-app authentication | Critical |
| H1 | Notifications render blank — frontend/DB field contract mismatch | High |
| H2 | `job_circulars` RLS exposes `official_url` to anonymous users | High |
| H3 | Promo `used_count` inflates on unpaid orders; non-atomic | High |
| H4 | Decrypted PIN/password served with no re-auth, audit trail, or rate limit | High |
| H5 | Real project identifiers committed; hardcoded fallbacks bypass env | High |
| H6 | Sensitive PII (NID, DOB, documents) with no policy/consent/retention | High |
| H7 | Customer reviews auto-approve to the public site | High |
| M1–M10 | Duplicate-TrxID check unreliable, raw error leakage, missing headers, quotas, app-code collisions, dual order pipelines, fragile sheet mapping, unescaped doc names, no boot validation, bind address | Medium |
| L1–L6 | Monolithic files, stale README, no tests/lint/CI, a11y, housekeeping | Low |

---

## Critical

### C1 — Order IDs collide, and anyone can overwrite an existing order
`public/script.js:1877`, `public/script.js:3183`, `server.js:958`

The order ID is generated **in the browser** as `JS-<year>-<1000..9999>` — only **9,000 possible values per year**. Two independent failures follow:

1. **Accidental collisions.** By the birthday bound, ~95 orders in a year gives a ~50% chance of a duplicate. Because the server writes with
   ```js
   .upsert(extendedRecord, { onConflict: 'order_id' })   // server.js:958
   ```
   a collision silently **overwrites** the earlier customer's row — including `user_id`, `amount`, `items`, `trx_id`, and resetting statuses to `Pending`. One customer loses their order and history.
2. **Deliberate hijacking.** `/api/orders` is unauthenticated, so an attacker can replay order IDs `JS-2026-1000 … JS-2026-9999` and overwrite (or probe) other people's orders. `job_applications` cascade from `order_id`, so the blast radius covers application tracking too.

Nothing on the server validates the format, length (40-char slice), or ownership of an incoming `orderId`.

**Fix**
- Generate the ID server-side with real entropy and ignore any client value:
  ```js
  const orderId = `JS-${new Date().getFullYear()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  ```
- Make creation **insert-only**; a repeat `order_id` must return `409`, never upsert. Reserve `upsert` for explicitly idempotent retries keyed by `(order_id, user_id)`.
- Have the client send an idempotency key (UUID) instead of a display ID, and show the server-issued `order_id` in the success screen.

---

### C2 — The client decides what it pays
`server.js:669–736` (`resolveOrderItemsAndTotal`)

The pricing "verification" falls back to client-supplied numbers in three places:

```js
// server.js:673 — digital service with a missing/invalid serviceId
return { verifiedAmount: Math.round(fallbackAmount), verifiedItems: clientItems, ... };  // fallbackAmount = req.body.amount

// server.js:721 — job item whose id is not in job_circulars
const fee = dbJob ? … : Math.max(1, Math.round(Number(it.fee || 99)));

// server.js:736 — nothing resolvable at all
const finalAmount = computedTotal > 0 ? computedTotal : Math.round(fallbackAmount);
```

A caller can post `{ orderType: "job_bundle", items: [{ id: 999999, title: "X", fee: 1 }] }` and get a valid `payment_orders` row for ৳1, plus `job_applications` rows, notifications, and Sheet entries. Sending `orderType: "digital_service"` with no `serviceId` trusts `amount` outright (`server.js:673`).

**Fix**
- Reject the request when any item ID cannot be resolved to an active `job_circulars` row (`400 — item unavailable`).
- Never accept a client `amount`; compute it exclusively from DB rows.
- Add a DB-side `amount > 0` sanity floor plus an admin-visible mismatch flag.

---

### C3 — Unauthenticated order creation with no rate limiting
`server.js:847` (and `:740` promo validation, `:1327` reviews)

`POST /api/orders` accepts anonymous traffic and, per request, writes to `payment_orders`, `job_applications`, `application_status_history`, `notifications`, `google_sheets_sync_logs`, and possibly the live Google Sheet. There is no rate limit, captcha, or duplicate-name/phone throttling anywhere in the app. Consequences: junk orders that admins must triage manually, Drive/Sheets quota burn, and promo-code exhaustion (H3).

The response also echoes internals:
```js
res.status(201).json({ order: extendedRecord, savedInDb, syncedToSheet, dbError, sheetError });
```
`dbError`/`sheetError` are raw Supabase/Google messages sent to an anonymous caller.

**Fix**
- Require a session for order submission (the client already has one when logged in), or gate anonymous use behind a challenge.
- Add `express-rate-limit` (e.g. 5 orders/hour/IP, 20 promo checks/10 min) and a per-phone daily cap.
- Return a generic failure to the client; log details server-side only.

---

### C4 — The Google Sheet is an unauthenticated admin console
`server.js:1093–1211`, `lib/sheetsStorage.js:112–140`

`GET /api/orders` is not just a read: on every call it pulls statuses from the Sheet and **writes them into `payment_orders`**:

```js
.from('payment_orders')
.update({ payment_status: live.payment_status, work_status: live.work_status, admin_notes: live.admin_notes })
```

There is no admin role, no in-app authentication, and no audit trail (`admin_activity_logs` exists in the schema but nothing writes to it). Whoever holds edit access to that private Sheet — or the Google account that owns it — can mark any payment `Verified` and any job `Completed`. Because the mapping is positional (`'Payment Submissions'!H2:K1000` → orderId, pay, work, notes), a single inserted column silently shifts every status onto the wrong order.

A write-on-GET also means a customer refreshing their dashboard triggers DB mutations.

**Fix**
- Move status changes behind an authenticated admin route (`requireAuth` + role claim) and keep the Sheet as a one-way export only.
- If Sheet-driven updates must stay, validate the header row on read and refuse to sync when headers don't match exactly.
- Log every status transition to `admin_activity_logs`, and move sync to a scheduled job rather than a user-triggered GET.

---

## High

### H1 — Notifications always render empty (live functional bug)
`public/script.js:3623–3636` vs `supabase/migrations/20261203000001_…sql` (`notifications`) and `server.js:1024`

The table and the server insert use `title`, `message`, `order_id`. The dashboard reads:

```js
const title = bn ? (n.title_bn || n.title_en) : (n.title_en || n.title_bn);
const body  = bn ? (n.body_bn  || n.body_en ) : (n.body_en  || n.body_bn );
…
${n.related_order_id ? … }
```

None of those fields exist, so `escText(undefined)` → `""`. Customers get notification rows with a blank title, blank body, and no "View Order" button, while the unread badge increments — the notification feature looks broken to end users.

**Fix:** align on the schema (`n.title`, `n.message`, `n.order_id`) or add i18n columns; add a single normalizer for API → view models so this class of drift can't recur.

### H2 — `official_url` is protected in the API but public in the database
`supabase/migrations/20261201000003_job_circulars.sql:51–56`, `server.js:1189` (`mapDbJobToFrontend`)

`mapDbJobToFrontend` deliberately omits `official_url` and `ministryApplicationLink` — the comment even says so. But the RLS policy grants `select` on the **whole table** to `anon`, and the anon/publishable key ships to every browser. Anyone can call PostgREST directly:

```
GET /rest/v1/job_circulars?select=official_url&is_active=eq.true
```

…and get exactly what the business model withholds.

**Fix:** column-level grants (`grant select (id, org, …, fee) on public.job_circulars to anon`) or expose a public `job_circulars_public` view. Apply the same audit to `service_packages` and `service_reviews`.

### H3 — Promo usage is consumed by unpaid, unverified orders
`server.js:769–785`, `server.js:980`

```js
await supabaseAdmin
  .from('promo_codes')
  .update({ used_count: Number(appliedPromo.used_count || 0) + 1 })
```

`used_count` increments the moment an order row is created — before any payment verification — so junk orders (C3) can exhaust a limited campaign. It is also a read-modify-write on a value fetched earlier: concurrent requests either lose increments or overrun the limit. There is no per-user or per-order uniqueness check, so one customer can reuse a code indefinitely (each use just bumps the counter); `usage_limit` is only compared against the counter, never against actual verified payments.

**Fix**
- Record promo applications in a `promo_redemptions(order_id, promo_id, user_id, unique)` table and increment atomically:
  ```sql
  update promo_codes set used_count = used_count + 1
  where id = $1 and (usage_limit is null or used_count < usage_limit)
  returning used_count;
  ```
- Count usage at payment verification, and enforce one redemption per user.

### H4 — Credential vault: good crypto, weak access control
`server.js:1215–1247`, `lib/credentialCrypto.js`

The AES-256-GCM format (`enc:v1:iv:tag:ciphertext`) with a per-message random IV and auth tag is correct. What surrounds it is thin:

- `/api/applications/:id/credentials` returns **plaintext PIN and password** to the browser on a normal bearer token — no step-up re-auth, no expiry, no audit entry, no rate limit (so a stolen token can drain every credential by enumeration).
- If `CREDENTIAL_ENCRYPTION_KEY` is unset, the route throws and returns **500** for every application, even ones without a PIN; `/api/public-config` doesn't report crypto readiness, so the UI can't warn anyone.
- The SHA-256 fallback for a non-hex key (`credentialCrypto.js:13`) silently accepts weak keys; nothing enforces 32 bytes of entropy.

**Fix:** report readiness in `/api/public-config`, refuse to boot in production without a 64-hex key, add re-auth or a short-lived one-time reveal token, rate-limit to a handful per hour, and write audit rows on every decryption.

### H5 — Real identifiers committed; env can be bypassed
`.env.example`, `server.js:30–31`, `lib/sheetsStorage.js:3`

`.env.example` contains the **live Supabase project URL, a publishable key, and the real Google Sheet ID**, and the same values are hardcoded as fallbacks in the server:

```js
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://YOUR-PROJECT.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_…';
const DEFAULT_SHEET_ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'; // redacted in this copy
```

The anon key is public by design, but the Sheet ID is not, and the fallbacks mean a misconfigured deploy (or a fork) silently points at your production data. `ENABLE_GOOGLE_SHEETS` gates all Sheet syncing in code but is **missing from `.env.example`**, so a fresh setup thinks sync is broken.

**Fix:** placeholders only in `.env.example` (`SUPABASE_URL=https://YOUR-PROJECT.supabase.co`), drop the hardcoded fallbacks in favour of a boot-time check that fails fast, and document every variable the code reads.

### H6 — Sensitive data with no policy, consent, or retention
`supabase/migrations/20261201000001_…sql`, `public/profile.html`, `public/script.js:2417/2434/2619`

The system collects full name, mobile, DOB, NID number, education records, address, and uploaded certificate/ID images — in Bangladesh, clearly personal data under the Data Protection Act's intent. There is:

- no privacy policy, terms, or consent checkbox anywhere (`PUBLIC_FILES` in `server.js:196` lists only marketing pages);
- no data-retention or account-deletion path (documents live in Drive indefinitely; `DELETE /api/documents/:id` is per-file only);
- PII mirrored into `localStorage` on every profile load, readable by any XSS or shared-device user.

The README itself flags this as unfinished. It's the largest non-technical risk in the repo.

**Fix:** publish `/privacy.html` + `/terms.html`, add an explicit consent checkbox before NID/upload steps, stop writing NID/DOB to `localStorage` (keep only a display name), and provide "delete my account and documents" end-to-end.

### H7 — Reviews auto-approve to production
`server.js:1359`; RLS policy in `20261203000001_…sql`

```js
.insert({ …, is_approved: true })
```

Combined with the anon-readable "approved reviews" policy and the unauthenticated `POST /api/orders`, anyone can create a ৳1 order, mark it… well, at least create an order and then publish arbitrary text on your marketing site (escaped, so no XSS — but spam). The "✓ Verified Order" badge also only proves *an order row exists*, not that money moved.

**Fix:** default `is_approved` to `false` with an admin moderation step, require the linked order to be `payment_status = 'Verified'` **and** `work_status = 'Completed'`, and rate-limit submissions.

---

## Medium

**M1 — Duplicate-TrxID check is unreliable** (`server.js:873–882`). `ilike('trx_id', trxId)` treats the caller's `%`/`_` as SQL wildcards, `.maybeSingle()` returns an **error** (not a row) when more than one match exists and that error is ignored, and there is no unique index on `trx_id`. Result: duplicates and near-duplicates slip through, and two users can claim the same transaction. Normalize the value (uppercase, trim, strip wildcards), check `.limit(1)`, add a partial unique index `where payment_status <> 'Rejected'`, and do the insert first so the constraint arbitrates.

**M2 — Raw error messages reach clients.** Every handler ends with `res.status(500).json({ error: err.message })` (12 occurrences, e.g. `server.js:333, 385, 511`). Supabase/Drive messages leak table names, policy text, and file IDs. Use a central error middleware that logs and returns a generic message plus a request ID.

**M3 — Missing security headers / inline file serving** (`server.js:169–184`, `:565`). Only `X-Content-Type-Options: nosniff` is set. No CSP, HSTS, `Referrer-Policy`, or `X-Frame-Options`/`frame-ancestors`. `/api/documents/:id/file?inline=1` serves user-uploaded PDFs from your own origin; a PDF polyglot executed as HTML would run same-origin. Add Helmet with a strict CSP (allow `fonts.googleapis.com`/`gstatic`, `wa.me`), and send `Content-Security-Policy: sandbox` on the file route.

**M4 — Uploads: no quota, loose order linkage** (`server.js:389–511`). Nothing caps total documents or bytes per user, so Drive quota is an open target. `order_id`/`application_id` come from the request body with no ownership check, so a client can tag a document onto someone else's order. Cap total size/count per user and verify the referenced order belongs to the caller.

**M5 — Application-code collisions vanish silently** (`server.js:629–633`, `:996`). `makeAppCode` concatenates `Date.now()%10⁴` and a 4-digit random; `job_applications.app_code` is `unique`, and the insert error is swallowed (`if (createdApp)`), so a collision produces an order with no tracking row. The schema already has `private.application_code_seq` — use it, and surface insert failures instead of ignoring them.

**M6 — Two parallel order pipelines.** Every checkout does a `no-cors` POST of PII to a Google Form (`script.js:2044`) **and** a JSON post to `/api/orders`. `GOOGLE_FORM_CONFIG` is entirely empty (`script.js:1146`), so that branch currently never runs — dead code that will leak PII to Google Forms the moment someone fills it in. Delete it; the Form/Sheet path is superseded by the API.

**M7 — Fragile Sheet column contract** (`lib/sheetsStorage.js:100–140`). Reading `H2:K1000` and writing `I:row:K:row` assumes an exact layout that `appendOrderToSheet` only partially controls. Validate the header row and fail loudly (and log to `google_sheets_sync_logs`, which only records success/failure today).

**M8 — Two unescaped interpolations** (`script.js:2665–2672`). `renderDocuments` injects `${doc.file_name}` and `${getDocTypeLabel(doc.doc_type)}` without `escText` — unlike every other renderer in the file. Server-side filename sanitization and the `slot_key` regex make this low-risk today, but an admin-created slot title flows straight into HTML.

**M9 — No boot-time configuration validation.** Missing `SUPABASE_SERVICE_ROLE_KEY`, `CREDENTIAL_ENCRYPTION_KEY`, or Drive credentials only surface as 500s at request time (`server.js:219` exposes partial readiness). Validate on startup, log a clear report, refuse to serve in production with hard requirements missing. Also: no `/healthz`, no graceful shutdown, and `app.listen(PORT, '127.0.0.1')` (`server.js:1524`) breaks container/VM hosts where the proxy connects from another address — bind `0.0.0.0` (or make it configurable) and keep 127.0.0.1 only for local dev.

**M10 — localStorage / cloud order divergence** (`script.js:2117`). Checkout still appends to the local order list even when authenticated; `renderSavedAndOrders` then ignores local data once `currentCloudOrders` is non-empty, so guest-created history disappears after sign-in and stale local rows can resurface offline. Keep cloud as the single source of truth once a session exists.

---

## Low / polish

- **L1 — Monoliths.** `server.js` is 1,529 lines covering config, upload validation, auth, profiles, documents, pricing, promos, orders, reviews, jobs, and static serving; `public/script.js` is 4,130 lines loaded on every page; `style.css` is 4,620 lines. Split the server into `routes/`, `middleware/`, `services/` with Express routers and a shared `asyncHandler`; split the client into ES modules (auth, cart, checkout, dashboard, documents) so pages only load what they need.
- **L2 — Stale README.** It still says "frontend demo — open `index.html`, no build step" and warns there's no backend. Actual setup (Supabase migrations in order, Google OAuth via `npm run drive-auth`, Vercel env vars, Sheet tab naming, `ENABLE_GOOGLE_SHEETS`) is undocumented anywhere. Rewrite it as a deployment runbook.
- **L3 — No tests, lint, formatting, or CI.** Zero automated coverage for the pricing/promo/order logic — exactly the code with money attached. Add Vitest/Jest for `resolveOrderItemsAndTotal`, `resolvePromoDiscount`, `validateUploadedFile`, `credentialCrypto` round-trip; add ESLint + Prettier and a GitHub Action.
- **L4 — Accessibility.** Dialogs set `role="dialog" aria-modal="true"` and handle Escape (`script.js:2284`) but don't trap focus or restore it on close; the full-screen loader (`page-loader`) can strand keyboard users; `<html lang="bn">` never updates when the user toggles to English.
- **L5 — Housekeeping.** `.gitignore` misses `.env.*` patterns, logs, and OS/editor junk. `package.json` has no `engines` or `dev` script; pin `node >=20`. `vercel.json`'s `includeFiles` is fine but should be documented.
- **L6 — Content/legal review.** Marketing copy promises "সরকারি চাকরির আবেদন" assistance while the API deliberately hides official application links. That's a defensible service, but the disclaimers need to be unmistakable at the point of payment, and the ৳99-per-job fee should be itemised against what is actually delivered.

---

## What's already good (keep it)

- Service-role key never reaches the browser; the anon key is only used for auth and the fallback read path.
- Upload pipeline: per-type size caps, MIME allowlist, extension check, **and** magic-byte verification (`server.js:68–123`) plus filename sanitization.
- AES-256-GCM credential vault with random IVs and auth tags; `application_deliveries` has no public RLS policy, so ciphertext can't leak via PostgREST.
- Strict static allowlist instead of `express.static` on the project root — `.env`, `server.js`, and migrations are unreachable.
- Pinned `@supabase/supabase-js` UMD served from `/vendor/supabase.js`, so no CDN supply-chain dependency for auth.
- `escText()` applied consistently across the renderers (only M8 is an exception), with `textContent` used for user names.
- Migrations are additive/idempotent (`if not exists`, `drop … if exists`), include a backfill DO block, and use `security definer` with `set search_path = ''` — genuinely careful SQL.
- Exactly pinned dependency versions, all of which resolve on npm.

---

## Suggested order of work

1. **Today:** server-generate order IDs, make creation insert-only, reject unknown item IDs / client amounts (C1, C2).
2. **This week:** require auth + rate limits on `/api/orders` and `/api/promo/validate` (C3); fix the notification field mismatch (H1); move status writes behind an authenticated admin route (C4); column-grant `job_circulars` (H2).
3. **Next sprint:** promo redemptions table + atomic increment (H3); re-auth/audit for the vault (H4); env hygiene and boot validation (H5, M9); privacy policy + consent + retention (H6); review moderation (H7).
4. **Then:** error middleware and security headers (M1–M3), quotas and ownership checks (M4–M5), delete the dead Google Form path (M6), then pay down the structure/test debt (L1–L3) starting with tests around pricing and promos.
