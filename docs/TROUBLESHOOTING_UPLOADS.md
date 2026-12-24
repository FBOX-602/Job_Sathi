# ডকুমেন্ট আপলোড ব্যর্থ? — কারণ খুঁজে বের করার গাইড

ড্যাশবোর্ডের তিনটি কার্ড (**শিক্ষাগত সনদপত্র · NID/জন্ম নিবন্ধন · অন্যান্য ডকুমেন্ট**) পুরোনো
**Google Drive** আপলোড ব্যবহার করে। ফাইল ঠিকঠাক Google Drive-এ না গেলে আগে শুধু
“কিছু একটা সমস্যা হয়েছে” দেখাত — এখন কারণটাও বলা হয়।

---

## ১. এক নজরে সব অবস্থা: `/api/healthz`

ব্রাউজারে খুলুন:

```
https://<আপনার-সাইট>/api/healthz
```

```json
{
  "status": "ok",
  "checks": { "supabase": true, "drive": true, "converter": true, "credentialVault": true },
  "database": { "readable": true, "probe": 4, "error": null },
  "driveStatus": {
    "configured": true,
    "reachable": false,
    "error": "invalid_grant",
    "account": null,
    "quota": null
  },
  "converter": { "enabled": true, "reachable": true, "tesseract": true, "version": "2026-12-25.1" }
}
```

- `driveStatus.reachable: true` → Drive সংযোগ ঠিক; সমস্যা অন্য জায়গায় (ফাইল সাইজ/টাইপ/কোটা)।
- `driveStatus.reachable: false` → নিচের টেবিল দেখুন, `error` অনুযায়ী কাজ করুন।
- `driveStatus.account` মাস্ক করা (`om***@gmail.com`) — কোন অ্যাকাউন্টে সেভ হচ্ছে তা বোঝার জন্য।
- `quota.free` → ওই Drive-এ কত বাইট খালি আছে।

> `/api/healthz` শুধু **পড়ে** দেখে (`about.get`), কিছু লিখে না, মোছে না।

---

## ১.১ লোকাল মেশিন থেকেই দ্রুত পরীক্ষা

রেপোতে `.env` থাকলে (একই `GOOGLE_DRIVE_*` ভ্যালু):

```bash
npm run drive-check
```

আউটপুট: `token: OK` + অ্যাকাউন্ট + খালি জায়গা, অথবা `token: FAILED` + কারণ ও সমাধান।
এটি Vercel-এর `/api/healthz`-এর মতোই read-only — কিছু আপলোড বা ডিলিট করে না।

## ২. `error` অনুযায়ী সমাধান

| `error` | মানে | কী করবেন |
|---|---|---|
| `not_configured` | `GOOGLE_DRIVE_CLIENT_ID/SECRET/REFRESH_TOKEN` কোনোটা নেই | Vercel-এ তিনটি env দিন, তারপর Redeploy |
| `invalid_grant` | **সবচেয়ে সাধারণ** — refresh token মেয়াদোত্তীর্ণ বা বাতিল | নিচের “৩. টোকেন নতুন করে নিন” |
| `insufficientPermissions` / `403` | scope বদলেছে (`drive.file` নয়) | একইভাবে নতুন করে authorize করুন |
| `storageQuotaExceeded` | Drive ভরে গেছে | জায়গা খালি করুন বা অন্য ড্রাইভে টোকেন নিন |
| `accessNotConfigured` | Google Cloud প্রজেক্টে **Drive API** চালু নেই | APIs & Services → Library → Google Drive API → Enable |
| `ENOTFOUND` / `ETIMEDOUT` | নেটওয়ার্ক/ফায়ারওয়াল | হোস্ট থেকে `googleapis.com`-এ যাওয়া যায় কি না দেখুন |

> সম্পূর্ণ নতুন OAuth client / নতুন Google Cloud project বানিয়ে সব কিছু আপডেট করতে চাইলে
> ধাপে ধাপে গাইড: **`docs/SETUP_GOOGLE_DRIVE.md`**।

### `invalid_grant` কেন হঠাৎ হয়?
Google Cloud → OAuth consent screen যদি **Testing** অবস্থায় থাকে, তাহলে refresh token
**৭ দিন পরেই** মেয়াদ শেষ হয় — ঠিক এটাই “আগে কাজ করত, এখন আর করছে না”র সবচেয়ে বড় কারণ।
সমাধান: consent screen **Publishing status → In production** করুন (verification লাগতে পারে),
অথবা প্রতি ৭ দিনে নতুন টোকেন নিন।

---

## ৩. টোকেন নতুন করে নিন (৫ মিনিট)

নিজের কম্পিউটারে প্রজেক্ট ফোল্ডারে:

```bash
# .env-এ থাকতে হবে:
# GOOGLE_DRIVE_CLIENT_ID=...
# GOOGLE_DRIVE_CLIENT_SECRET=...
# GOOGLE_DRIVE_REDIRECT_URI=http://localhost:3456/oauth2callback
npm run drive-auth
```

1. টার্মিনালে দেওয়া লিংকটি ব্রাউজারে খুলুন → যেই Gmail-এ ফাইল সেভ হবে সেই অ্যাকাউন্টে সাইন-ইন
2. “This app isn't verified” এলে **Advanced → Go to (unsafe)** (নিজের অ্যাপ, নিরাপদ)
3. অনুমতি দিন → টার্মিনালে `GOOGLE_DRIVE_REFRESH_TOKEN=...` প্রিন্ট হবে (এবং `.env`-এ বসে যাবে)
4. সেই নতুন টোকেন Vercel → Settings → Environment Variables → `GOOGLE_DRIVE_REFRESH_TOKEN`-এ বসিয়ে
   **Redeploy** করুন
5. `/api/healthz` আবার খুলুন → `driveStatus.reachable: true` হওয়া উচিত

> পুরোনো ফোল্ডার (`Client_Storage/<client_code>`) মুছবেন না — ফাইল ওখানেই থাকে।
> টোকেন বদলালেও পুরোনো ফাইল অ্যাক্সেসযোগ্য থাকবে, যদি একই Google অ্যাকাউন্ট ব্যবহার করেন।

---

## ৪. আপলোডের অন্যান্য নিয়ম

| নিয়ম | মান |
|---|---|
| ফাইল টাইপ | PDF / JPG / PNG (প্রোফাইল ছবি), ডকুমেন্টে PDF/ছবি |
| প্রতি ফাইল | সর্বোচ্চ ৫ MB (প্রোফাইল ছবি ২ MB) |
| মোট | ব্যবহারকারীপ্রতি ৪০টি ডকুমেন্ট, ২০০ MB |
| প্রমাণ | ফাইলের ভেতরের bytes যাচাই হয় — `.jpg` নাম দিয়ে PDF দিলে বাদ যাবে |

এই সীমার বাইরে গেলে বাংলায় নির্দিষ্ট বার্তা দেখাবে (`file_too_large`, `quota_exceeded` ইত্যাদি)।

---

## ৫. Drive সমস্যা এড়াতে: নতুন স্ক্যানার ব্যবহার করুন

`CONVERTER_SERVICE_URL` সেট থাকলে প্রোফাইল পেজে **🔍 অফলাইন স্মার্ট ডকুমেন্ট স্ক্যানার**
দেখা যায়। এটি:

- ফাইল Google Drive-এ **পাঠায় না** — শুধু টেক্সট পড়ে তথ্য বের করে
- ক্রেতা যাচাই করে **নিশ্চিত করার পর** প্রোফাইল ফর্ম পূরণ করে
- Google Drive টোকেন/কোটা/নেটওয়ার্ক — কোনোটার উপর নির্ভর করে না

তাই Drive সংযোগ ভাঙা থাকলেও প্রোফাইল তৈরি করা যায়।

---

## ৬. এখনো সমাধান না হলে যা পাঠাবেন

1. `/api/healthz`-এর পুরো JSON
2. আপলোডের সময় দেখানো বাংলা বার্তা (এখন এতে `কোড` ও `রিকোয়েস্ট` আইডি থাকে)
3. Vercel → Deployments → Functions → **Logs**-এ ওই request id-এর লাইন

এই তিনটি থাকলে কারণ ১ মিনিটে ধরা যায়।
