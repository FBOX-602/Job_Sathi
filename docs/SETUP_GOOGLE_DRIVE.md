# Google Drive নতুন করে সেটআপ (নতুন OAuth client + refresh token)

লক্ষ্য: প্রোফাইল ছবি/ডকুমেন্ট আপলোড আবার চালু করা — নতুন Google Cloud OAuth client
বানিয়ে, নতুন refresh token নিয়ে, Vercel-এ আপডেট করা।

> ⚠️ **আগে এই সিদ্ধান্তটা নিন**
> - **পথ A — একই Google Cloud project, টোকেন নতুন** (সহজ, পুরোনো ফাইল অ্যাক্সেসযোগ্য থাকে) → শুধু
>   “ধাপ ৫: নতুন টোকেন” করুন। বেশিরভাগ ক্ষেত্রে এটাই দরকার।
> - **পথ B — সম্পূর্ণ নতুন project/client** (নিচের ধাপ ১–৬): নতুন অ্যাপ আগের অ্যাপের বানানো
>   ফোল্ডার/ফাইল **দেখতে পাবে না** (`drive.file` scope)। অ্যাপ নিজে থেকেই নতুন
>   `Client_Storage/<client_code>` ফোল্ডার বানিয়ে প্রোফাইলে আইডি বসিয়ে দেবে, কিন্তু পুরোনো
>   আপলোড করা ফাইল ওই অ্যাপ দিয়ে ডাউনলোড হবে না (ফাইলগুলো আপনার Drive-এ থেকেই যাবে)।

---

## ধাপ ১ — Google Cloud project

1. https://console.cloud.google.com → উপরে project selector → **New project**
   (নাম যেমন `job-sathi-drive`) → Create → নতুন project-টি select করুন।

## ধাপ ২ — Google Drive API চালু

1. বাঁ মেনু → **APIs & Services → Library**
2. “Google Drive API” খুঁজুন → **Enable**

## ধাপ ৩ — OAuth consent screen

1. **APIs & Services → OAuth consent screen**
2. User type: **External** → Create
3. পূরণ করুন:
   - App name: `eApplyBD` (বা যা চান)
   - User support email, Developer contact email: আপনার ইমেইল
4. **Scopes → Add or remove scopes** → শুধু এই একটি দিন:
   ```
   https://www.googleapis.com/auth/drive.file
   ```
   (এটি “non-sensitive” — দ্রুত অনুমোদন হয়, পুরো Drive পড়ার অনুমতি লাগে না)
5. **Test users**: এখনো Testing-এ থাকলে যে Gmail দিয়ে আপলোড হবে সেটি যোগ করুন
6. **Publishing status → Publish app** করুন (Testing রাখলে refresh token **৭ দিনে** এক্সপায়ার হয় —
   এটাই “আগে কাজ করত, এখন করে না”র মূল কারণ)
   `drive.file` scope হওয়ায় সাধারণত verification লাগে না।

## ধাপ ৪ — OAuth client (Web application)

1. **APIs & Services → Credentials → Create credentials → OAuth client ID**
2. Application type: **Web application**
3. Name: `job-sathi-web`
4. **Authorized redirect URIs** → Add:
   ```
   http://localhost:3456/oauth2callback
   ```
   (`GOOGLE_DRIVE_REDIRECT_URI` অন্য কিছু হলে সেটাই দিন)
5. Create → **Client ID** ও **Client secret** কপি করুন

> লোকাল PC-তে কিছু চালাতে না চাইলে (শুধু ব্রাউজার + Vercel): **`docs/DRIVE_TOKEN_WITHOUT_PC.md`**
> — OAuth Playground দিয়ে একই টোকেন, কোনো `npm install` ছাড়াই।

## ধাপ ৫ — নতুন refresh token নিন (লোকাল মেশিনে)

প্রজেক্ট ফোল্ডারের `.env`-এ বসান:

```env
GOOGLE_DRIVE_CLIENT_ID=....apps.googleusercontent.com
GOOGLE_DRIVE_CLIENT_SECRET=...
GOOGLE_DRIVE_REDIRECT_URI=http://localhost:3456/oauth2callback
# নতুন সেটআপে খালি রাখুন — অ্যাপ নিজেই ফোল্ডার বানাবে
GOOGLE_DRIVE_ROOT_FOLDER_ID=
```

তারপর:

```bash
npm run drive-auth
```

1. টার্মিনালে দেখানো লিংকটি ব্রাউজারে খুলুন
2. **“This app isn't verified”** এলে → *Advanced* → *Go to (unsafe)* (নিজের অ্যাপ, নিরাপদ)
3. **যে Gmail-এ ফাইল সেভ হবে** সেটাতেই সাইন-ইন করুন (অন্য অ্যাকাউন্টে দিলে সেখানেই ফাইল যাবে)
4. সব টিক দিয়ে Continue → টার্মিনালে `GOOGLE_DRIVE_REFRESH_TOKEN=...` প্রিন্ট হবে, `.env`-এও বসে যাবে
5. পরীক্ষা:
   ```bash
   npm run drive-check
   ```
   ```
   client id   : 1234…ps.googleusercontent.com
   redirect    : http://localhost:3456/oauth2callback
   token       : OK
   account     : om***@gmail.com
   free space  : 12.4 GB (of 15 GB)
   ```

## ধাপ ৬ — Vercel-এ আপডেট + Redeploy

Vercel → প্রজেক্ট (**job-sathi-black**) → Settings → Environment Variables → **Production**:

| Variable | নতুন মান |
|---|---|
| `GOOGLE_DRIVE_CLIENT_ID` | নতুন Client ID |
| `GOOGLE_DRIVE_CLIENT_SECRET` | নতুন Client Secret |
| `GOOGLE_DRIVE_REFRESH_TOKEN` | ধাপ ৫-এ পাওয়া টোকেন |
| `GOOGLE_DRIVE_REDIRECT_URI` | `http://localhost:3456/oauth2callback` |
| `GOOGLE_DRIVE_ROOT_FOLDER_ID` | খালি (অটো-তৈরি) — চাইলে নির্দিষ্ট ফোল্ডার আইডি |

> পুরোনো মান থাকলে **Edit করে** বদলান, আলাদা করে নতুন ভ্যারিয়েবল বানাবেন না।
> সেভ করে **Deployments → Redeploy** (শুধু env বদলালে পুরোনো বিল্ডে কাজ করে না)।

## ধাপ ৭ — যাচাই

1. খুলুন `https://job-sathi-black.vercel.app/api/healthz`
   ```json
   "driveStatus": { "configured": true, "reachable": true,
                    "account": "om***@gmail.com", "quota": { "limit": …, "usage": …, "free": … } }
   ```
2. সাইটে সাইন-ইন → ডকুমেন্ট সেকশন → প্রোফাইল ছবি আপলোড → সফল হলে “সংরক্ষিত হয়েছে”
3. Google Drive-এ দেখুন: `Client_Storage/CLIENT-0001/Profile_Photo/`
   (প্রথম আপলোডে ফোল্ডারগুলো নিজে থেকেই তৈরি হবে)

---

## হোস্টে Python সার্ভিস (স্ক্যানার) — সাথে মনে রাখুন

আপলোডের সমস্যার সমাধান হলেও স্ক্যানারের জন্য আলাদা দুটি env লাগবে:

```
CONVERTER_SERVICE_URL=https://<OCR সার্ভিসের ঠিকানা>
CONVERTER_INTERNAL_SECRET=<Python সার্ভিসের একই সিক্রেট>
```

Redeploy-এর পর `healthz`-এ `converter.enabled: true, reachable: true` দেখলে
প্রোফাইল পেজে 🔍 স্ক্যানার ব্লক আসবে — তখন Drive-এর উপর নির্ভর না করেই প্রোফাইল তৈরি হবে।

---

## নতুন ক্লায়েন্টে পুরোনো ফাইল

- পুরোনো `GOOGLE_DRIVE_ROOT_FOLDER_ID` ভ্যালু **নতুন project-এ দেবেন না** — নতুন অ্যাপ ওই ফোল্ডার
  দেখতে পাবে না, তাই খালি রাখাই ঠিক। অ্যাপ নতুন করে ফোল্ডার বানাবে।
- পুরোনো আপলোড করা ফাইল আপনার Drive-এ থাকবে; চাইলে হাতে সরিয়ে/মুছে ফেলতে পারেন।
- পুরোনো `client_documents` রো-গুলোর ফাইল নতুন অ্যাপ দিয়ে ডাউনলোড হবে না — ব্যবহারকারী
  “প্রতিস্থাপন (Replace)” করে নতুন করে আপলোড করলেই ঠিক হয়ে যাবে।
