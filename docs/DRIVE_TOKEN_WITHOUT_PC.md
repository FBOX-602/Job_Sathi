# লোকাল PC ছাড়াই নতুন Google Drive refresh token (OAuth Playground)

প্রজেক্ট ক্লোন/`npm install` ছাড়াই শুধু ব্রাউজার দিয়ে নতুন `GOOGLE_DRIVE_REFRESH_TOKEN`
তৈরি করা যায়। Google-এর নিয়মে **অ্যাকাউন্ট মালিককে একবার “Allow” চাপতে হয়** — এই একটি
ধাপই কোনো টুল দিয়ে অটোমেট করা যায় না, বাকি সব এখানেই বলা আছে।

---

## ধাপ ১ — OAuth client-এ Playground-এর redirect URI যোগ করুন

Google Cloud Console → **APIs & Services → Credentials** → আপনার OAuth client (Web application) → Edit

**Authorized redirect URIs** → Add URI:

```
https://developers.google.com/oauthplayground
```

Save। (পুরোনো `http://localhost:3456/oauth2callback`-ও থাকতে দিন।)

## ধাপ ২ — Playground খুলুন

https://developers.google.com/oauthplayground

ডান দিকে ⚙️ (gear) আইকন → টিক দিন:

- ☑ **Use your own OAuth credentials**
- OAuth Client ID: আপনার Client ID
- OAuth Client secret: আপনার Client Secret

(ঐচ্ছিক) ☑ *Force prompt → consent* — এতে প্রতিবার নতুন refresh token পাওয়া নিশ্চিত হয়।

## ধাপ ৩ — স্কোপ ও অনুমতি

1. বাঁ দিকের “Step 1 — Select & authorize APIs” বক্সে লিখুন/বেছে নিন:
   ```
   https://www.googleapis.com/auth/drive.file
   ```
2. **Authorize APIs** → যে Gmail-এ ফাইল সেভ হবে সেটিতে সাইন-ইন
3. “Google hasn't verified this app” এলে → **Advanced → Go to … (unsafe)** → **Allow**

## ধাপ ৪ — টোকেন নিন

1. **Step 2 — Exchange authorization code for tokens** → **Exchange authorization code for tokens**
2. Response-এ `"refresh_token": "1//0g..."` — পুরোটা কপি করুন
   - `refresh_token` না এলে: https://myaccount.google.com/permissions → অ্যাপটি Remove access →
     ধাপ ৩ আবার করুন (এবার Force consent টিক দিয়ে)

## ধাপ ৫ — Vercel-এ বসান (কোড না ছুঁয়ে)

Vercel → প্রজেক্ট **job-sathi-black** → Settings → **Environment Variables** → Production:

| Key | Value |
|---|---|
| `GOOGLE_DRIVE_REFRESH_TOKEN` | ধাপ ৪-এর টোকেন (পুরোনোটার উপর **Edit**) |
| `GOOGLE_DRIVE_CLIENT_ID` | নতুন Client ID |
| `GOOGLE_DRIVE_CLIENT_SECRET` | নতুন Client Secret |
| `GOOGLE_DRIVE_REDIRECT_URI` | `https://developers.google.com/oauthplayground` |
| `GOOGLE_DRIVE_ROOT_FOLDER_ID` | `11l1xRPINZFi6bCY8fHLGTkk9it76iztM` (আপনার `Client_Storage`) |

তারপর **Deployments → Redeploy** (env বদলালে পুরোনো বিল্ডে কাজ করে না)।

## ধাপ ৬ — যাচাই

```
https://job-sathi-black.vercel.app/api/healthz
```
```json
"driveStatus": { "configured": true, "reachable": true, "account": "om***@gmail.com" }
```

তারপর সাইট থেকে একটি ছবি আপলোড → Google Drive-এ
`Client_Storage/CLIENT-XXXX/Profile_Photo/`-এ ফাইলটি দেখা যাবে।

---

## টোকেন যাতে আর না মরে

Google Cloud → **OAuth consent screen → Audience → Publishing status → Publish app**
(Testing থাকলে refresh token ৭ দিনে এক্সপায়ার হয় — এটাই বারবার ভাঙার কারণ।)

## নিরাপত্তা

- Client secret ও refresh token কাউকে পাঠাবেন না, চ্যাটে পেস্ট করবেন না, GitHub-এ কমিট করবেন না।
- শুধু Vercel-এর Environment Variables-এ রাখুন।
- টোকেন ফাঁস হলে: myaccount.google.com/permissions → Remove access → নতুন টোকেন নিন।
