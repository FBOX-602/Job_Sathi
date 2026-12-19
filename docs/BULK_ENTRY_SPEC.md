# Bulk Job Circular Entry — Implementation Spec

> **Status:** the database half is ready and merged in this repo
> (`supabase/migrations/20261219000002_bulk_entry_job_codes.sql`).
> The panel half must land in **`FBOX-602/job-Shatha-admin`** — this session has
> no write access there (GitHub App installation only covers `Job_Sathi`), so
> apply it in a panel session (or via the patch this doc describes).

---

## 0. Why the panel must change

`job-Shatha-admin/server.js → buildDbJobPayload()` currently throws away the
position-specific data:

```js
vacancies: '',  vacancies_en: '',
grade: '',      grade_en: '',
salary: '',     salary_en: '',
description: '', description_en: '',
requirements: [], requirements_en: [],
```

and there is **no PDF column at all** (`official_url` is just a link). So a bulk
form cannot store vacancies / qualification / experience / salary / PDF without
(a) the additive migration above and (b) sending those fields.

## 1. Database contract (already merged)

New nullable columns on `public.job_circulars`:

| column | type | purpose |
|---|---|---|
| `job_code` | text, unique (partial index) | `JOB-2026-0001` — permanent, never changes on edit |
| `qualification`, `qualification_en` | text | শিক্ষাগত যোগ্যতা |
| `experience`, `experience_en` | text | অভিজ্ঞতা |
| `pdf_url` | text | original circular PDF (Drive link) |

Existing rows keep `job_code = NULL` → nothing was modified. The panel shows
`job_code || '#' + id` so legacy posts keep their old identifier.

Code reservation (atomic, server-only):

```sql
-- returns e.g. {JOB-2026-0007,JOB-2026-0008,JOB-2026-0009}
select public.next_job_codes(3);
```

## 2. Backend (paste into `job-Shatha-admin/server.js`)

Add next to the existing `POST /api/admin/jobs` — the single-entry route stays
exactly as it is.

```js
// ---- helpers -------------------------------------------------------------
const BN_MONTHS_SHORT = ['জানুয়ারি','ফেব্রুয়ারি','মার্চ','এপ্রিল','মে','জুন','জুলাই','আগস্ট','সেপ্টেম্বর','অক্টোবর','নভেম্বর','ডিসেম্বর'];
const toBnDigits = (s) => String(s).replace(/[0-9]/g, (d) => '০১২৩৪৫৬৭৮৯'[Number(d)]);

function isIsoDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}
/** <input type="date"> value → the display strings this database already uses. */
function dateTexts(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  const en = d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const bn = `${toBnDigits(String(d.getUTCDate()).padStart(2, '0'))} ${BN_MONTHS_SHORT[d.getUTCMonth()]} ${toBnDigits(d.getUTCFullYear())}`;
  return { iso, bn, en };
}

async function reserveJobCodes(count) {
  const { data, error } = await supabaseAdmin.rpc('next_job_codes', { p_count: count });
  if (error) {
    // migration not applied yet → save the positions without codes
    const missing = /does not exist|Could not find the function|PGRST202|42883/i.test(error.message || '');
    if (missing) return { codes: [], migrationPending: true };
    throw new Error(error.message);
  }
  return { codes: Array.isArray(data) ? data : [], migrationPending: false };
}

// ---- bulk save ------------------------------------------------------------
app.post('/api/admin/jobs/bulk', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const common = body.common || {};
    const positions = Array.isArray(body.positions) ? body.positions : [];

    if (positions.length === 0) throw new Error('অন্তত একটি পদ যোগ করুন।');
    if (!isIsoDate(common.applyStartDate) || !isIsoDate(common.applyEndDate)) {
      throw new Error('আবেদনের শুরুর ও শেষ তারিখ ক্যালেন্ডার থেকে নির্বাচন করুন।');
    }
    if (common.applyStartDate > common.applyEndDate) {
      throw new Error('শুরুর তারিখ শেষ তারিখের পরে হতে পারে না।');
    }

    const start = dateTexts(common.applyStartDate);
    const end = dateTexts(common.applyEndDate);
    const ministry = String(common.ministryCompanyName || '').trim();
    const ministryEn = String(common.ministryCompanyNameEn || ministry).trim();
    if (!ministry) throw new Error('মন্ত্রণালয় / প্রতিষ্ঠানের নাম দিন।');

    const link = String(common.applicationLink || common.officialUrl || '').trim();
    if (link && !/^https?:\/\//i.test(link)) throw new Error('আবেদন লিংক http(s):// দিয়ে শুরু হতে হবে।');
    const pdfUrl = String(common.pdfUrl || '').trim(); // Drive URL after upload, optional

    const rows = positions.map((position, index) => {
      const designation = String(position.jobDesignation || '').trim();
      if (!designation) throw new Error(`পদ #${index + 1}: Job Designation (বাংলা) দিন।`);

      // Reuse the existing builder so every legacy column keeps its exact shape
      // (dates stay the localised text the site already parses).
      const base = buildDbJobPayload({
        jobDesignation: designation,
        jobDesignationEn: position.jobDesignationEn,
        ministryCompanyName: ministry,
        ministryCompanyNameEn: ministryEn,
        applyStartDate: start.bn,
        applyStartDateEn: start.en,
        applyEndDate: end.bn,
        applyEndDateEn: end.en,
        fee: position.fee
      });

      return {
        ...base,
        vacancies: String(position.vacancies ?? '').trim(),
        vacancies_en: String(position.vacancies ?? '').trim(),
        grade: String(position.grade ?? '').trim(),
        grade_en: String(position.grade ?? '').trim(),
        salary: String(position.salary ?? '').trim(),
        salary_en: String(position.salaryEn ?? position.salary ?? '').trim(),
        qualification: String(position.qualification ?? '').trim(),
        qualification_en: String(position.qualificationEn ?? position.qualification ?? '').trim(),
        experience: String(position.experience ?? '').trim(),
        experience_en: String(position.experienceEn ?? position.experience ?? '').trim(),
        description: String(position.otherInfo ?? '').trim(),
        description_en: String(position.otherInfoEn ?? position.otherInfo ?? '').trim(),
        official_url: link || base.official_url || '#',
        pdf_url: pdfUrl || null
      };
    });

    const { codes, migrationPending } = await reserveJobCodes(rows.length);
    const withCodes = rows.map((row, i) => ({ ...row, ...(codes[i] ? { job_code: codes[i] } : {}) }));

    // ONE .insert(array) call = one SQL statement = all-or-nothing.
    let { data, error } = await supabaseAdmin.from('job_circulars').insert(withCodes).select('*');
    if (error && /duplicate key|unique/i.test(error.message || '')) {
      const retry = await reserveJobCodes(rows.length);
      ({ data, error } = await supabaseAdmin
        .from('job_circulars')
        .insert(rows.map((row, i) => ({ ...row, ...(retry.codes[i] ? { job_code: retry.codes[i] } : {}) })))
        .select('*'));
    }
    if (error) throw new Error(error.message);

    res.status(201).json({
      created: (data || []).length,
      migrationPending: Boolean(migrationPending),
      jobs: (data || []).map(mapDbJobToFrontend)
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});
```

Expose the code to the UI — one line inside `mapDbJobToFrontend`:

```js
    jobCode: row.job_code || '',
```

### Search by Job ID

`GET /api/admin/jobs?q=JOB-2026-0007` (or filter client-side in the list):
match `job_code` case-insensitively, and fall back to numeric `id` so legacy
posts stay findable. Regex used by the panel's search box:

```js
const term = q.trim().toLowerCase();
job.jobCode?.toLowerCase().includes(term) || String(job.id) === term || job.jobDesignation.toLowerCase().includes(term)
```

## 3. Frontend (paste into `public/app.js` + `public/index.html`)

A second card, **"Bulk Entry — একাধিক পদ"**, above the existing single form
(nothing in the old form is touched):

1. **Common information** (once): Ministry/Company (বাংলা), (English),
   `Apply Start Date` and `Apply End Date` as `<input type="date">` (browser
   calendar — no manual typing), Application Link, original PDF file (optional).
2. **Positions**: a collapsible card per position with
   Job Designation (বাংলা / English), Vacancies, শিক্ষাগত যোগ্যতা, অভিজ্ঞতা,
   বেতন / গ্রেড, অন্যান্য তথ্য, and buttons **Duplicate / Remove**.
3. **Add Another Position** appends a card; the header shows `পদ সংখ্যা: N`.
4. **Save All Positions** → `POST /api/admin/jobs/bulk`.
5. On success: green panel listing the new codes (`JOB-2026-0001 …`), the list
   refreshes, and each new card in the normal list shows its Job ID badge.

Rules baked into the UI: at least one position, designation required, start ≤
end (blocked in the picker via `end.min = start.value`), duplicate copies all
fields but **not** the code (the server assigns a new one).

Minimal CSS (theme variables only, added at the end of `public/style.css`):

```css
.bulk-card { border:1px solid #e5e9e2; border-radius:14px; padding:16px; margin-bottom:14px; background:#fff; }
.bulk-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:12px; }
.bulk-pos { border:1px solid #e5e9e2; border-radius:12px; padding:12px; margin-bottom:10px; background:#fbfdf8; }
.bulk-pos[data-open="false"] .bulk-pos-body { display:none; }
.bulk-pos-head { display:flex; justify-content:space-between; align-items:center; gap:8px; cursor:pointer; }
.bulk-code { font-family:Manrope,sans-serif; font-weight:700; color:#0b3b2e; }
```

## 4. Testing checklist (must be run in the panel session)

- [ ] একবার Common Info দিয়ে ২০+ পদ একসঙ্গে Save → সবগুলো রেকর্ড তৈরি
- [ ] প্রতিটি পদের আলাদা `JOB-2026-XXXX`, ডুপ্লিকেট নেই (DB unique index)
- [ ] Edit করলে কোড অপরিবর্তিত, Duplicate করলে **নতুন** কোড
- [ ] `JOB-2026-0007` দিয়ে সার্চ → নির্দিষ্ট পদ
- [ ] Calendar: টাইপ না করে শুধু ক্লিক করে তারিখ, start ≤ end
- [ ] পুরোনো Single Job Entry আগের মতোই কাজ করছে (কোড ছাড়া, `#id` দেখাচ্ছে)
- [ ] পুরোনো ৬২টি রো অক্ষত (`select count(*) from job_circulars` = ৬২)
- [ ] মাইগ্রেশন না চালানো অবস্থায়ও bulk save কাজ করে (কোড ছাড়া)

## 5. Safety summary

- Migration: **additive only** — ৬টি nullable কলাম, ১টি সিকোয়েন্স, ১টি ফাংশন,
  ১টি unique index. কোনো `DROP`/`DELETE`/`UPDATE` নেই।
- পুরোনো ডেটা: `job_code` NULL-ই থাকে → কিছুই বদলায় না।
- Bulk insert: একটাই `.insert([...])` স্টেটমেন্ট → PostgreSQL-এ atomic; মাঝপথে
  ব্যর্থ হলে একটি রেকর্ডও সেভ হবে না (কোড রিজার্ভ হলে সেগুলো শুধু ফাঁক থেকে যায়,
  যা ক্ষতিকর নয়)।
- Existing single-entry endpoint, theme, colors, typography — অপরিবর্তিত।
