# Circular Date Monitoring & Alert System

সার্কুলারের **শুরু/শেষ তারিখ** দেখে অটোমেটিক মেয়াদ হিসাব, অ্যাডমিন ব্যাজ, নোটিফিকেশন ও অ্যাকশন — সব **Asia/Dhaka (UTC+6)** অনুযায়ী।

## ১. কী কী আছে

| জিনিস | ঠিকানা |
|---|---|
| অ্যাডমিন ড্যাশবোর্ড | `https://myapplication.mdomar.com/admin-circulars.html` |
| লিস্ট API | `GET /api/admin/circulars` (হলে `?status=expired`) |
| সামারি API | `GET /api/admin/circulars/summary` |
| অ্যালার্ট API | `GET /api/admin/circulars/alerts`, `POST /api/admin/circulars/alerts/seen` |
| অ্যাকশন | `POST /api/admin/circulars/:id/close|reopen|extend|archive|restore`, `PATCH /api/admin/circulars/:id` |
| অটো-স্ক্যান | পেজ খোলার সময় প্রতিবার + প্রতি ৬০ সেকেন্ডে; এছাড়া দৈনিক Vercel Cron `GET /api/cron/circular-lifecycle` |

সব API `auth.requireAdmin` দিয়ে সুরক্ষিত (আপনার ADMIN_EMAILS-এর অ্যাকাউন্ট + Supabase সেশন)।

## ২. স্ট্যাটাস

| ব্যাজ | অর্থ |
|---|---|
| 🟢 Active | মেয়াদ শেষ হয়নি |
| 🟡 Expiring Soon | ২৪ ঘণ্টার মধ্যে শেষ (শেষ দিনের ২৩:৫৯:৫৯ ঢাকা পর্যন্ত বৈধ) |
| 🔴 Expired | শেষ তারিখ পার |
| ⚪ Upcoming | শুরুর তারিখ এখনো আসেনি |
| ⚫ তারিখ নেই | `end_date` পড়া যায় না — কখনো নিজে থেকে Expired ধরা হবে না |
| 🔵 বন্ধ / ⚫ আর্কাইভ | অ্যাডমিন বন্ধ বা সফট-ডিলিট করেছেন (অ্যালার্ট বন্ধ) |

## ৩. চালু করতে যা করবেন (একবার)

### (ক) মাইগ্রেশন — ঐচ্ছিক কিন্তু সুপারিশকৃত
Supabase → SQL Editor-এ `supabase/migrations/20261219000001_circular_lifecycle_alerts.sql` চালান।

- এটি **শুধু যোগ করে** (`closed_at`, `archived_at`, `circular_alerts` টেবিল + ইউনিক কী)।
- কোনো টেবিল/কলাম ড্রপ হয় না, কোনো পুরোনো ডেটা বদলায় না; দুইবার চালালেও নিরাপদ।
- **না চালালেও সব কাজ করে** — তখন অ্যালার্ট চলতি সেশনে দেখায় (স্থায়ীভাবে "একই পোস্টে একবার" নিশ্চিত করতে ফাইলটা চালান)।

### (খ) দৈনিক অটো-স্ক্যান — ঐচ্ছিক
Vercel → Project `job-sathi` → Settings → Environment Variables-এ `CRON_SECRET` (যেকোনো লম্বা র‍্যান্ডম স্ট্রিং) দিলে ক্রন রুটটি শুধু ওই সিক্রেট দিয়েই চলবে। না দিলে রুটটি অ্যাডমিন-সেশনেই সীমাবদ্ধ থাকে।
সময়সূচি: প্রতিদিন `01:15 UTC` = `07:15 ঢাকা` (`vercel.json` → `crons`)।

### (গ) প্যানেলে ছোট Status কলাম — এক মিনিট
`docs/panel-expiry-status.patch` ফাইলটি প্যানেল রিপোতে লাগান:

```bash
cd job-Shatha-admin
git checkout -b feat/circular-expiry-status
git apply /path/to/panel-expiry-status.patch
git add -A && git commit -m "feat(admin): circular expiry status badge"
git push -u origin feat/circular-expiry-status
```

তারপর PR খুলে মার্জ করলেই admin.mdomar.com-এ প্রতিটি সার্কুলারের পাশে ব্যাজ দেখাবে।
(আমি নিজে পুশ করতে পারিনি — এই সেশন থেকে ওই রিপোতে write অ্যাক্সেস নেই, GitHub-এ 403।)

## ৪. নিরাপত্তা

- ডেটাবেসে কোনো `DROP`/`DELETE`/`TRUNCATE` নেই; "ডিলিট" মানে **সফট-ডিলিট** (`archived_at`) — ডেটা থেকে যায়।
- `circular_alerts` টেবিলে RLS চালু, `anon`/`authenticated`-এর কোনো অনুমতি নেই — শুধু সার্ভার লেখে/পড়ে।
- পুরোনো পাবলিক সাইট, ডিজাইন, থিম এবং প্যানেলের বিদ্যমান ফিচার অপরিবর্তিত।
