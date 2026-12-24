# Job Sathi / আমাদের আবেদন

Client portal for a government-job application support service in Bangladesh. Customers sign in with
Google, complete a profile, upload documents, order application help, pay by bKash/Nagad/Rocket with a
transaction ID, and track every application through to delivery of the submitted confirmation and
portal credentials.

Bilingual UI (বাংলা / English), no build step, Node.js + Express + Supabase + Google Drive/Sheets.

---

## 1. What's in the box

| Area | Implementation |
|---|---|
| Frontend | Static HTML/CSS/JS in `public/` (no bundler), shared helpers in `public/js/shared.js` and `public/js/showcase.js` |
| HTTP layer | `server.js` (bootstrap) → `app.js` (middleware + routes) → `routes/*.js` |
| Domain logic | `lib/*` — config, pricing, promos, orders, validation, uploads, crypto, Drive, Sheets |
| Data | Supabase Postgres with row-level security; migrations in `supabase/migrations/` |
| Documents | Google Drive, organised per client (`Client_Storage/<CLIENT-CODE>/{Profile_Photo,Documents}`) |
| Payments | Manual bKash/Nagad/Rocket verification by TrxID (no gateway integration) |
| Admin | Google Sheet mirror (read-only import) + authenticated `/api/admin/*` endpoints |
| Tests | `node:test` — 129 unit/integration/security/UI tests (the UI suite uses jsdom), no external services required |

### Request flow (orders)

```
browser → POST /api/orders (Bearer token + Idempotency-Key)
        → auth → rate limit → per-user/per-phone caps
        → pricing from job_circulars / service_packages (client prices ignored)
        → promo validated + reserved atomically (Postgres function)
        → order_id generated server-side (crypto) → INSERT-only
        → job_applications + status history + notification
        → best-effort mirror to Google Sheets
        ← 201 { order }   (replay → 200, duplicate TrxID → 409)
```

---

## 2. Requirements

- **Node.js 20+** (CI runs 20 and 22; `package.json` declares `engines.node >= 20`)
- A Supabase project (Postgres + Auth with the Google provider enabled)
- A Google Cloud OAuth client (Drive file scope; Sheets if you enable the mirror)

---

## 3. Local setup

```bash
git clone <repo> && cd Job_Sathi
npm ci
cp .env.example .env          # then fill in the values
```

### 3.1 Environment

Every variable is documented in `.env.example`. The essentials:

| Variable | Required | Purpose |
|---|---|---|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | yes | Project endpoint + browser-safe key |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | Server-side privileged access — **never** ship to a browser |
| `CREDENTIAL_ENCRYPTION_KEY` | yes (prod) | 64 hex chars for AES-256-GCM credential storage |
| `GOOGLE_DRIVE_CLIENT_ID/SECRET/REFRESH_TOKEN` | for uploads | Document storage |
| `ADMIN_EMAILS` | for admin | Comma-separated allowlist for `/api/admin/*` |
| `ALLOWED_ORIGIN` | recommended | CORS allowlist |
| `REQUIRE_AUTH_FOR_ORDERS` | — | Default `true`; set `false` only for temporary guest checkout |
| `ENABLE_GOOGLE_SHEETS` + `GOOGLE_SHEET_ID` | optional | Admin Sheet mirror |
| `CONVERTER_SERVICE_URL` + `CONVERTER_INTERNAL_SECRET` | optional | Self-hosted offline document scanner (see `docs/HANDOFF_DOC_CONVERTER.md`) |

**Document → form autofill needs no configuration at all.** The scanner runs in the
customer's browser (tesseract.js, `ben`+`eng`, served from `public/js/ocr/`), so the
uploaded photo never leaves the device — only the recognised text is posted to
`/api/converter/text`. See `docs/OCR_IN_BROWSER.md`; refresh the vendored engine with
`npm run ocr:vendor`.

`/api/healthz` reports `documentScan.ready` (browser OCR assets) and `driveStatus`.

Uploads failing? Open `/api/healthz`, run `npm run drive-check`, and follow `docs/TROUBLESHOOTING_UPLOADS.md` (fresh OAuth setup: `docs/SETUP_GOOGLE_DRIVE.md`).

Generate the encryption key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The server validates configuration at boot (`lib/config.js`). In production a missing
`SUPABASE_*` or `CREDENTIAL_ENCRYPTION_KEY` is fatal; in development it logs a warning.

### 3.2 Database

Apply the migrations **in filename order** (they are additive and idempotent):

```bash
# Supabase CLI
supabase link --project-ref <your-project-ref>
supabase db push

# or paste each file into the SQL editor, oldest first
```

Required manual step after `20261204000001_security_hardening.sql`:

```sql
-- Grant admin rights to your account (or rely on ADMIN_EMAILS)
insert into public.admin_users (user_id, email)
select id, email from auth.users where email = 'you@example.com'
on conflict (user_id) do nothing;
```

### 3.3 Google Drive

```bash
npm run drive-auth     # opens the consent URL, writes the refresh token + folder id to .env
```

### 3.4 Run

```bash
npm start        # http://localhost:3000
npm run dev      # same, with --watch
```

Health probe: `GET /api/healthz` → `{status:'ok'|'degraded', checks:{...}}`.

---

## 4. API (customer)

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/api/public-config` | — | Public keys, feature flags, privacy version |
| `GET` | `/api/healthz` | — | Liveness + config readiness |
| `GET` | `/api/jobs`, `/api/services`, `/api/reviews` | — | Public catalogue (no `official_url`) |
| `POST` | `/api/promo/validate` | — | Rate limited |
| `POST` | `/api/orders` | Bearer (default) | Prices from DB, `Idempotency-Key` supported |
| `GET` | `/api/orders` | Bearer | Own orders + applications + progress |
| `GET` | `/api/me` | Bearer | Profile, documents, slots, consent state |
| `PUT` | `/api/profile` | Bearer | Whitelisted fields + consent record |
| `POST`/`PUT`/`GET`/`DELETE` | `/api/documents[/:id[/file]]` | Bearer | Magic-byte validated, quota enforced |
| `GET` | `/api/dashboard-summary` | Bearer | Counts + notifications (`title`/`message`/`order_id`) |
| `PATCH` | `/api/notifications/:id/read` | Bearer | `all` marks everything read |
| `POST` | `/api/reviews` | Bearer | Requires Verified **and** Completed order |
| `POST` | `/api/applications/:id/credentials/reveal-token` | Bearer | Issues a single-use token (TTL 120 s) |
| `GET` | `/api/applications/:id/credentials?token=` | Bearer | Consumes the token, audited |
| `DELETE` | `/api/account` | Bearer | `{"confirmation":"DELETE"}`; removes Drive files + account |

## 5. API (admin)

All require a Bearer token whose email is in `ADMIN_EMAILS` or `admin_users`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/admin/whoami` | Verify admin access |
| `GET` | `/api/admin/orders` | List orders (`payment_status`, `work_status`, `limit`) |
| `PATCH` | `/api/admin/orders/:orderId` | Update payment/work status + notes (audited) |
| `PATCH` | `/api/admin/applications/:id` | Update application status, history + customer notification |
| `GET`/`PATCH` | `/api/admin/reviews[/:id]` | Moderate reviews (`is_approved`, `admin_reply`) |
| `POST` | `/api/admin/sheets/sync` | Import statuses after validating the Sheet header row |
| `GET` | `/api/admin/audit` | Recent admin activity |

---

## 6. Testing

```bash
npm test                 # all 129 tests
npm run test:unit        # pricing, promos, order ids, uploads, crypto, sheets, rate limits, notifications, showcase rules
npm run test:integration # real Express app + in-memory Supabase/Drive/Sheets fakes
npm run test:dom         # homepage in a real DOM (jsdom): card cap, See more, gated payment UI
npm run lint
```

Integration tests boot the actual app on an ephemeral port and exercise
authentication, pricing, idempotency, duplicate TrxIDs, promo limits, admin authorisation, credential
reveal, upload validation and error masking. The UI suite loads `index.html` / `jobs.html` into jsdom
with stubbed network responses and asserts what a visitor would actually see — 6 cards on the homepage,
the "See more" target, and that no payment UI exists before the selection is confirmed. No network,
database, or Google credentials are needed.

---

## 7. Deployment

### Vercel

1. Import the repo; framework preset **Other**.
2. Set every variable from `.env.example` in Project → Settings → Environment Variables.
   `SUPABASE_SERVICE_ROLE_KEY` and `CREDENTIAL_ENCRYPTION_KEY` are required in production.
3. `server.js` exports the Express app; `vercel.json` already includes `public/**` and the pinned
   Supabase UMD bundle.
4. Set `ALLOWED_ORIGIN` to your production origin (Vercel URLs are picked up automatically).

### Any Node host / container

```bash
NODE_ENV=production HOST=0.0.0.0 PORT=3000 npm start
```

Bind to `0.0.0.0` behind a proxy, set `TRUST_PROXY=true`, and terminate TLS at the proxy.

### Operational notes

- Rate-limit counters are in-process. With multiple instances, limits are per instance — swap in a
  shared store (`lib/rateLimit.js` accepts any store with `hit()`/`reset()`) for strict global limits.
- Credential reveal tokens are in-process for the same reason; use sticky sessions or a shared store
  if you run more than one instance.
- The Google Sheet is a **mirror**, not a control surface: importing statuses requires an admin call.

---

## 8. Security model (short version)

- Service-role key never reaches the browser; `/api/public-config` exposes only the anon key.
- Orders: server-issued IDs, insert-only writes, DB-derived prices, duplicate TrxID protection,
  idempotency keys, per-user/per-phone caps.
- Authorization: bearer-token auth on every private route; admin allowlist; origin check on mutations.
- Uploads: size + MIME + extension + magic-byte checks, filename sanitising, per-user quota, and a
  `sandbox` CSP on file responses.
- Personal data: consent recorded, privacy/terms pages, NID/DOB/address never cached in
  `localStorage`, self-service account deletion, credential reveals audited.
- Errors: clients receive a generic message + request id; details stay in server logs.

See `CODE_REVIEW_FIXES.md` for the item-by-item status of the security review and
`supabase/migrations/20261204000001_security_hardening.sql` for the database-side controls.

---

## 9. Project layout

```
app.js                 Express app factory (middleware, routes, static allowlist)
server.js              Bootstrap: config validation, listener, graceful shutdown
routes/                public | account | order | admin
lib/                   config, auth, pricing, promo, orders, uploads, crypto, drive, sheets,
                       notifications, audit, rate limits, validation, reveal tokens
public/                HTML pages, style.css, script.js, js/shared.js, js/showcase.js,
                       privacy.html, terms.html
supabase/migrations/   Ordered, additive SQL migrations
tests/                 node:test suites + in-memory fakes
scripts/authorize-drive.js
```

## 10. Known limitations

- UI behaviour is tested in jsdom (`npm run test:dom`), not in a real browser: layout, CSS media
  queries and cross-browser rendering still need a manual visual pass.
- Google Drive/Sheets and Supabase migrations are not exercised in CI (no credentials); they are
  covered by unit tests around their pure logic and by manual setup steps above.
- Invoice PDF export loads jsPDF/html2canvas from cdnjs (allowlisted in the CSP). Vendoring them
  locally would remove the remaining third-party dependency.
- Payment verification stays manual by design (TrxID + admin review); no payment gateway is integrated.
