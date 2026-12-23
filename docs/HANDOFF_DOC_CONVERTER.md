# অফলাইন স্মার্ট ডকুমেন্ট কনভার্টার — হ্যান্ডঅফ

**তারিখ:** ২০২৬-১২-২৫ · **ব্রাঞ্চ:** `arena/50215ee0-job-sathi`
**নীতি:** সম্পূর্ণ self-hosted। কোনো GenAI API নেই, কোনো cloud OCR নেই, কোনো নতুন DB সার্ভার নেই। পুরোনো সাইট, থিম, রুট, টেবিল — কিছুই ভাঙা হয়নি; সব কিছু যোগ (additive) করা হয়েছে।

---

## ১. কীভাবে কাজ করে (flow)

```
ক্রেতা (profile.html)
  └─ ফাইল drag-drop  ──POST /api/converter/extract──▶ Node (Vercel)
                                                        │  magic-byte যাচাই,
                                                        │  ৫ MB/১০ ফাইল সীমা,
                                                        │  rate-limit, auth
                                                        ▼
                                             Python FastAPI (VPS/Docker)
                                               ├─ PyMuPDF: ডিজিটাল PDF টেক্সট
                                               ├─ না পেলে রেন্ডার @300 DPI
                                               ├─ OpenCV: grayscale→denoise→CLAHE→deskew→threshold
                                               ├─ Tesseract ben+eng
                                               └─ rule-based BN/EN parser
                                                        │  draft{fields,conflicts}
                                                        ▼
  যাচাই UI ◀── draft + বর্তমান প্রোফাইল মান ────────────┘
  (প্রতি ফিল্ডে status, দ্বন্দ্বে বিকল্প, কাঁচা OCR টেক্সট)
        │  "নিশ্চিত করে সেভ করুন" চাপলে
        ▼
  PUT .../preview  →  POST .../confirm  →  profiles (column + application_data)
```

**কোনো কিছু সেভ হয় না যতক্ষণ ক্রেতা নিজে নিশ্চিত না করেন।** খালি মান কখনো পুরোনো তথ্য মুছে দেয় না।

---

## ২. যা যা যোগ হয়েছে

| ফাইল | কাজ |
|---|---|
| `services/doc-converter/app/main.py` | FastAPI: `/health`, `/extract` (internal secret) |
| `services/doc-converter/app/ocr_engine.py` | PyMuPDF → রেন্ডার → OpenCV → Tesseract, SHA-256 ক্যাশ, lazy import |
| `services/doc-converter/app/parser.py` | ১০০% rule-based BN/EN লেবেল-ভ্যালু, ডকুমেন্ট টাইপ ও পরীক্ষা-লেভেল শনাক্তকরণ, conflict চিহ্নিতকরণ |
| `services/doc-converter/app/normalizer.py` | বাংলা→ইংরেজি অঙ্ক, তারিখ, GPA, বোর্ড, জেন্ডার, মোবাইল, NID, ইমেইল |
| `services/doc-converter/app/security.py` | এক্সটেনশন/MIME/magic-byte/সাইজ যাচাই, নিরাপদ ফাইলনাম, `hmac.compare_digest` |
| `services/doc-converter/tests/*` | ২৪টি pytest (normaliser, security, parser, API) |
| `services/doc-converter/Dockerfile` | Tesseract `ben+eng` সহ ইমেজ |
| `lib/converter.js` | ফিল্ড-ক্যাটালগ + **non-destructive merge** নিয়ম |
| `lib/converterStore.js` | session স্টোর; মাইগ্রেশন না থাকলে in-memory ফলব্যাক |
| `routes/converterRoutes.js` | `extract` / `sessions/:id` / `preview` / `confirm` |
| `supabase/migrations/20261225000001_offline_doc_converter.sql` | নতুন ২টি টেবিল + RLS (শুধু `create ... if not exists`) |
| `public/profile.html` + `script.js` + `style.css` | স্ক্যানার ব্লক, যাচাই UI (বাংলা/ইংরেজি) |
| `public/js/errors.js` | **পুরো সাইটের** API এরর বাংলায় — আর কাঁচা ইংরেজি বার্তা দেখাবে না |
| `tests/converter.test.js`, `converter.dom.test.js`, `errors.browser.test.js` | ৩৬টি নতুন Node টেস্ট |

**টেস্ট অবস্থা:** `python -m pytest tests -q` → **24 passed**; `npm test` → **293 passed**; `npm run lint` → পরিষ্কার।

---

## ৩. আপনাকে যা করতে হবে (ধাপে ধাপে)

### ধাপ ১ — SQL মাইগ্রেশন চালান (আবশ্যক নয়, কিন্তু recommended)

ফাইল: `supabase/migrations/20261225000001_offline_doc_converter.sql`

Supabase → SQL Editor-এ পুরো ফাইলটি পেস্ট করে **একবার** Run করুন।
এটি শুধু দুটি **নতুন** টেবিল বানায় (`document_import_sessions`, `document_extractions`) — কোনো বিদ্যমান টেবিল ছোঁয় না, কিছু ডিলিট করে না।

> মাইগ্রেশন না চালালেও ফিচার কাজ করবে (মেমোরি ফলব্যাক), কিন্তু স্ক্যান সেশন সার্ভার রিস্টার্টে হারিয়ে যাবে এবং `/api/converter/sessions/:id` পুরোনো সেশন খুঁজে পাবে না।

### ধাপ ২ — Tesseract ইনস্টল করুন (Windows হলে)

1. https://github.com/UB-Mannheim/tesseract/wiki থেকে ইনস্টলার নামান।
2. ইনস্টলে **Additional language data → Bengali** টিক দিন (অথবা `ben.traineddata` ফাইলটি `C:\Program Files\Tesseract-OCR\tessdata\` এ কপি করুন)।
3. যাচাই করুন:
   ```powershell
   tesseract --version
   tesseract --list-langs      # ben এবং eng দুটোই দেখা যাবে
   ```

### ধাপ ৩ — Python সার্ভিস চালু করুন

**Windows:**
```powershell
cd services\doc-converter
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
$env:CONVERTER_INTERNAL_SECRET = "<লম্বা র‍্যান্ডম স্ট্রিং>"
$env:CONVERTER_TESSERACT_CMD  = "C:\Program Files\Tesseract-OCR\tesseract.exe"
uvicorn app.main:app --host 127.0.0.1 --port 8001
```

**Linux/VPS (systemd):** `/etc/systemd/system/doc-converter.service`
```ini
[Unit]
Description=Job Sathi doc converter
After=network.target

[Service]
WorkingDirectory=/opt/job-sathi/services/doc-converter
Environment=CONVERTER_INTERNAL_SECRET=<secret>
Environment=CONVERTER_TESSERACT_LANG=ben+eng
ExecStart=/opt/job-sathi/services/doc-converter/.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8001
Restart=always

[Install]
WantedBy=multi-user.target
```
```bash
sudo apt install tesseract-ocr tesseract-ocr-ben
sudo systemctl daemon-reload && sudo systemctl enable --now doc-converter
```

**Docker (বিকল্প):**
```bash
docker build -t job-sathi-doc-converter services/doc-converter
docker run -d --restart=always --name doc-converter -p 127.0.0.1:8001:8001 \
  -e CONVERTER_INTERNAL_SECRET=<secret> job-sathi-doc-converter
```

যাচাই: `curl http://127.0.0.1:8001/health` → `"tesseract": true`, `"problems": []`।

### ধাপ ৪ — Node app-এ দুটি env ভ্যারিয়েবল দিন

Vercel → Project → Settings → Environment Variables (অথবা সার্ভারের `.env`):

| Variable | মান |
|---|---|
| `CONVERTER_SERVICE_URL` | `http://<OCR হোস্ট>:8001` (Vercel থেকে পাবলিক HTTPS হলে `https://...`) |
| `CONVERTER_INTERNAL_SECRET` | ধাপ ৩-এর **একই** সিক্রেট |

ঐচ্ছিক: `CONVERTER_TIMEOUT_MS` (ডিফল্ট 45000), `CONVERTER_HOURLY_LIMIT` (ডিফল্ট 30), `CONVERTER_MAX_MB` (5), `CONVERTER_MAX_FILES` (10)।

তারপর Redeploy। `CONVERTER_SERVICE_URL` না থাকলে স্ক্যানার ব্লকটি **লুকানোই থাকবে** — সাইট আগের মতোই চলবে।

> ⚠️ Vercel-এ Python সার্ভিস চলবে না (Tesseract/OpenCV বাইনারি দরকার)। তাই Vercel শুধু Node হোস্ট; OCR সার্ভিস আলাদা VPS/Windows মেশিনে। VPS আর Vercel একই মেশিনে না হলে সার্ভিসটি HTTPS + IP allowlist/ফায়ারওয়ালের পেছনে রাখুন, কারণ `X-Internal-Secret` হেডারটি প্লেইন HTTP-তে যায়।

### ধাপ ৫ — যাচাই করুন

1. `curl http://127.0.0.1:8001/health` → `ok: true`
2. `curl https://<সাইট>/api/public-config` → `"converterEnabled": true`
3. সাইটে সাইন-ইন → ড্যাশবোর্ড → ডকুমেন্ট সেকশনে **🔍 অফলাইন স্মার্ট ডকুমেন্ট স্ক্যানার** দেখা যাচ্ছে
4. SSC সার্টিফিকেটের ছবি আপলোড → নাম/পিতার নাম/GPA/সাল আসছে কি না দেখুন
5. দুই রকম জন্মতারিখ থাকা ২টি ফাইল একসাথে দিন → **দ্বন্দ্ব** দেখাচ্ছে কি না
6. একটি ফিল্ড বদলে **নিশ্চিত করে সেভ করুন** → প্রোফাইলে মান বসেছে; পুরোনো `extraNotes` ইত্যাদি অটুট আছে
7. আবার ফাইল দিয়ে **প্রোফাইল ফর্মের** অন্যান্য ঘর পূরণ হচ্ছে কি না দেখুন
8. বড় (৫ MB+) বা `.gif` ফাইল দিলে বাংলায় এরর দেখাচ্ছে কি না

### ধাপ ৬ — রোলব্যাক (যদি দরকার হয়)

- শুধু স্ক্যানার বন্ধ: `CONVERTER_SERVICE_URL` env মুছে Redeploy → ব্লকটি লুকিয়ে যাবে, আপলোড আগের মতোই চলবে।
- টেবিল মুছতে চাইলে (ঐচ্ছিক, ডেটা হারাবে):
  ```sql
  drop table if exists public.document_extractions;
  drop table if exists public.document_import_sessions;
  ```
  এগুলো নতুন টেবিল — `profiles`, `client_documents` বা অন্য কোনো ডেটার সাথে সম্পর্ক নেই।

---

## ৪. স্ক্যানার UI-তে কী দেখবেন

- ড্র্যাগ-ড্রপ অঞ্চল (PDF/JPG/PNG, ৫ MB, ১০টি), ফাইল তালিকা, প্রতিটি সরানোর বাটন
- **স্ক্যান করে তথ্য বের করুন** → হেডার: কতটি ফিল্ড পাওয়া গেছে (যেমন ১২/৩৪), দ্বন্দ্ব থাকলে হলুদ
- গ্রুপ: ব্যক্তিগত, যোগাযোগ, SSC, HSC, স্নাতক, স্নাতকোত্তর, অভিজ্ঞতা
- প্রতিটি ফিল্ডে: লেবেল, মান, স্ট্যাটাস চিপ (সংগৃহীত / রিভিউ প্রয়োজন / দ্বন্দ্ব / পাওয়া যায়নি), সোর্স ফাইল, বর্তমান প্রোফাইল মান ভিন্ন হলে সতর্কতা
- দ্বন্দ্বে ক্লিকযোগ্য বিকল্প (কোনটি সঠিক?)
- খোলা/বন্ধ করা যায় এমন **কাঁচা OCR টেক্সট**
- **নিশ্চিত করে প্রোফাইলে সেভ করুন ✓** — এটাই একমাত্র সেভ বাটন

---

## ৫. নিরাপত্তা ও ডেটা

| বিষয় | অবস্থা |
|---|---|
| Auth + same-origin | প্রতিটি রুটে `requireAuth` + `requireSameOrigin` |
| Ownership | সেশন শুধু মালিকের; অন্যের সেশন = 404 (আইডি অনুমান করেও কিছু পাওয়া যায় না) |
| Internal secret | `hmac.compare_digest`; না মিললে 401 |
| ফাইল যাচাই | এক্সটেনশন + MIME + magic-byte + সাইজ; ভুল হলে সার্ভিসে **যায়ই না** |
| ডকুমেন্ট সংরক্ষণ | স্ক্যানার কোনো ফাইল সংরক্ষণ করে না — শুধু টেক্সট/ফিল্ড (মাইগ্রেশন চালু থাকলে) |
| অপ্রয়োজনীয় পুনরাবৃত্তি | SHA-256 ক্যাশ (LRU 32) |
| রেট লিমিট | ক্রেতা-প্রতি ঘণ্টায় ৩০ স্ক্যান |
| SQL ইনজেকশন | Supabase কুয়েরি বিল্ডার + সব মান স্যানিটাইজ (`sanitizeApproved`) |
| XSS | সব রেন্ডার HTML-এস্কেপড, `textContent` ব্যবহার |
| RLS | নতুন দুটি টেবিলে `auth.uid() = user_id` পলিসি |

---

## ৬. সীমাবদ্ধতা (সৎ তালিকা)

- **মেমোরি ফলব্যাক:** মাইগ্রেশন না চালালে সেশন এক প্রসেসে থাকে; Vercel-এর মাল্টি-ইনস্ট্যান্সে confirm অন্য ইনস্ট্যান্সে গেলে 404 হতে পারে। তাই ধাপ ১ করুন।
- **OCR নির্ভুলতা:** ঘোলা ছবি, হাতে লেখা, বাঁকা স্ক্যান — কম নির্ভুল। tsents ৩০০ DPI + deskew সাহায্য করে, কিন্তু হাতে লেখা পড়া যায় না।
- **Tesseract প্রয়োজন:** `ben.traineddata` না থাকলে `ocr_unavailable` (৫০৩) + বাংলা বার্তা দেখাবে; ডিজিটাল PDF তখনো কাজ করবে।
- **ফিল্ড-সেট সীমিত:** শুধু প্রোফাইল ফর্মের ঘরগুলোই পাড়া হয়; সিভির পুরো অভিজ্ঞতা-তালিকা নয় (একটি designation/organisation)।
- **Python সাইড স্যান্ডবক্সে চালানো হয়নি:** শুধু parser/normalizer/security/API টেস্ট (২৪) এবং synthetic টেক্সটে যাচাই হয়েছে। আসল Tesseract পাইপলাইন আপনার হোস্টে ধাপ ৫-এর চেকলিস্ট দিয়ে যাচাই করুন।

---

## ৭. ফাইনাল ডেলিভারেবল ম্যাপিং

| # | চাওয়া হয়েছে | কোথায় |
|---|---|---|
| 1 | আপলোড UI (drag-drop, type, progress, remove, status) | `public/profile.html` `#docScanner`, `script.js` `dc*` |
| 2 | FastAPI + PyMuPDF + Tesseract ben+eng | `services/doc-converter/app/ocr_engine.py` |
| 3 | OpenCV প্রি-প্রসেসিং + SHA-256 ক্যাশ | `ocr_engine.py` |
| 4 | Rule-based BN/EN parser | `app/parser.py`, `app/normalizer.py` |
| 5 | ডকুমেন্ট টাইপ শনাক্তকরণ | `parser.detect_document_type` |
| 6 | ফিল্ড-ভ্যালু এক্সট্র্যাকশন + validation + conflict | `parser.py` `merge_documents` |
| 7 | যাচাই/সম্পাদনা UI (status, raw text, edit, confirm) | `script.js` `dcRenderReview` |
| 8 | শুধু confirm-এর পর সেভ | `routes/converterRoutes.js` `/confirm` |
| 9 | Additive DB + RLS | `supabase/migrations/20261225000001_offline_doc_converter.sql` |
| 10 | প্রোফাইল আপডেট (blank কখনো overwrite নয়) | `lib/converter.js` `mergeApprovedProfile` |
| 11 | শিক্ষা/অভিজ্ঞতা ম্যাপিং | `lib/converter.js` `FIELD_GROUPS` |
| 12 | Idempotent confirm + ownership + dedupe | `converterRoutes.js`, `converterStore.js` |
| 13 | ফেজড টেস্টিং | `pytest` ২৪ + `node --test` ৩৬ নতুন (মোট ২৯৩) |
| 14 | ডিপ্লয়মেন্ট + ব্যাকআপ/রোলব্যাক | এই ডকুমেন্টের ধাপ ২–৬ |

আবেদন-ফ্লো ইন্টিগ্রেশন (পরবর্তী ধাপ): স্ক্যান করা তথ্য `application_data`-তে থাকায় আবেদন ফর্মের autofill এখনই কাজ করবে; আলাদা করে আবেদন-পেজে স্ক্যানার বাটন যোগ করা বাকি — চাইলে পরের ধাপে করা যাবে।
