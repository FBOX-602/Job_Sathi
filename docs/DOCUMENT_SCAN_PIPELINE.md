# ডকুমেন্ট → প্রোফাইল ফর্ম পাইপলাইন (পরিকল্পনা ও ডেটাবেস)

লক্ষ্য: কাস্টমার **একসাথে ৪–১০টি** ডকুমেন্ট আপলোড করবে (NID, জন্ম নিবন্ধন, SSC/HSC/স্নাতক সনদ, CV…),
আপলোড শেষে **একবার স্ক্যান** হবে, পাওয়া তথ্য রিভিউ করে **এক ক্লিকে লম্বা আবেদন ফর্মে** বসবে,
এবং সবকিছু ডেটাবেসে সেভ থাকবে। **ছবি কোথাও (Drive/বাকেট) সেভ হবে না** — শুধু টেক্সট ও ফিল্ড।

---

## ১. এখন ডেটাবেসে কী আছে

| টেবিল | কী রাখে | কে তৈরি করে |
| --- | --- | --- |
| `document_slots` | অ্যাডমিন ঠিক করে কোন কোন ডকুমেন্ট লাগবে (`slot_key`, বাংলা/ইংরেজি নাম, max MB) | অ্যাডমিন প্যানেল |
| `client_documents` | কাস্টমারের আপলোড করা ফাইলের রেকর্ড (Drive-linked) | `/api/documents` |
| `profiles.application_data` | লম্বা আবেদন ফর্মের সব ঘর (JSONB) | `/api/profile` |
| `document_import_sessions` | একবার স্ক্যান = এক রেকর্ড (draft, approved, status) | `/api/converter/text` |
| `document_extractions` | প্রতি ডকুমেন্টের OCR টেক্সট + ফিল্ড | `/api/converter/text` |

কমতি ছিল: এক স্ক্যানে **কোন স্লটের কোন ডকুমেন্ট** ছিল, আর কোন ফিল্ড **কোন আপলোড থেকে** এসেছে — সেটা জোড়া লাগানোর কলাম।
সেইজন্যই নতুন মাইগ্রেশন: `supabase/migrations/20261226000001_document_scan_pipeline.sql` (শুধু কলাম যোগ, কিছু মুছে না)।

### নতুন কলাম

| টেবিল | কলাম | কাজ |
| --- | --- | --- |
| `document_import_sessions` | `source` (`browser_ocr`/`server_ocr`) | কোন ইঞ্জিন পড়েছে |
| | `slot_keys text[]` | এই স্ক্যানে কোন কোন স্লট ছিল |
| | `applied_keys text[]` | কোন ফিল্ডগুলো ফর্মে বসানো হয়েছে |
| | `client_document_ids uuid[]` | কোন কোন আপলোড থেকে পড়া হয়েছে |
| `document_extractions` | `slot_key` | ফাইলটি কোন স্লটের |
| | `client_document_id` | `client_documents`-এর সাথে লিংক (আপলোড মুছলে `set null`, টেক্সট থাকে) |
| | `character_count`, `confidence`, `source` | গুণমান ও অডিট |

---

## ২. পুরো প্রবাহ (কোন ধাপ কোথায়)

```
আডমিন প্যানেল
  └─ document_slots: "কোন ডকুমেন্টগুলো লাগবে"  →  কাস্টমারের ডকুমেন্ট ট্যাবে কার্ড তৈরি

কাস্টমার (ডকুমেন্ট ট্যাব)
  ├─ স্লটে ছবি আপলোড (একসাথে অনেকগুলো)                → /api/documents  → client_documents
  └─ "স্ক্যান করে ফর্ম পূরণ" চাপে
        ├─ ব্রাউজারেই OCR (tesseract.js, ben+eng) — ছবি ডিভাইস ছাড়ে না
        └─ POST /api/converter/text { documents:[{filename, text, slot_key?}] }
               ├─ lib/textParser.js : টেক্সট → ফিল্ড, দ্বন্দ্ব চিহ্নিত
               ├─ document_import_sessions (status = review_required, slot_keys)
               └─ document_extractions (প্রতি ফাইলের টেক্সট + ফিল্ড, slot_key সহ)

রিভিউ প্যানেল (একই পেজ)
  ├─ প্রতিটি ঘর: পাওয়া গেছে / যাচাই করুন / দুই ডকুমেন্টে আলাদা
  └─ "বাছাই করা তথ্য ফর্মে বসান"  → শুধু খালি ঘর পূরণ (কাস্টমারের লেখা কখনো মুছে না)

সেভ
  ├─ PUT /api/profile → profiles.application_data  (কাস্টমারের নিজের সেভ বাটন)
  └─ (ঐচ্ছিক) POST /api/converter/sessions/:id/confirm → applied_keys + confirmed_at স্ট্যাম্প
```

---

## ৩. ব্যাকএন্ড API

| এন্ডপয়েন্ট | অবস্থা | কাজ |
| --- | --- | --- |
| `GET /api/documents` | আছে | প্রোফাইল + ডকুমেন্ট + স্লট একসাথে |
| `POST /api/documents` | আছে | স্লটে ফাইল আপলোড |
| `POST /api/converter/text` | আছে | টেক্সট → ফিল্ড → সেশন; `documents[].slotKey` ও `documents[].documentId` নেয়, রেসপন্সে `slots`/`documentIds` |
| `GET /api/converter/sessions/:id` | আছে | সেশন + রিভিউ ভিউ |
| `POST /api/converter/sessions/:id/confirm` | আছে | অনুমোদিত ফিল্ড `application_data`-তে merge + স্ট্যাম্প, সেশনেও `applied_keys` (ফাঁকা কখনো যায় না) |
| `GET /api/ocr/status` | **নতুন** | ব্রাউজার স্ক্যানারের প্রি-ফ্লাইট: ইঞ্জিন ফাইলগুলো ডিপ্লয়ে আছে কি না |

নিরাপত্তা: সব লেখা `auth.requireAuth` + `requireSameOrigin`, স্ক্যান ৩০/ঘণ্টা/ইউজার, ফাইল ৫ MB/স্লট, এক স্ক্যানে সর্বোচ্চ ১০ ডকুমেন্ট।

---

## ৪. ফর্মে কোন ফিল্ড কোথায় বসে (ম্যাপিং)

`lib/textParser.js`-এর কী ↔ `public/profile.html`-এর `name=` — দুটো একই নাম ব্যবহার করে,
তাই আলাদা ম্যাপিং টেবিল লাগে না:

`name, nameBn, fatherName, fatherNameBn, motherName, motherNameBn, spouseName, dob, gender, nid, birthReg, passport,
phone, email, sscExam, sscBoard, sscRoll, sscResultOnly, sscGroup, sscYear, hscExam, hscBoard, hscRoll, hscResultOnly,
hscGroup, hscYear, gradExam, gradSubject, gradUniversity, gradResult, gradYear, gradDuration, mastersExam, mastersSubject,
mastersUniversity, mastersResult, mastersYear, mastersDuration, expDesignation, expOrganization`

পার্সার যে অতিরিক্ত কী বানায় (যেমন `institutionNote`) সেগুলো সার্ভারেই বাদ পড়ে — ফর্মে ভুল ঘরে কিছু বসে না।

---

## ৫. ধাপে ধাপে বাকি কাজ

- [x] **১** ব্রাউজার OCR + পার্সার + রিভিউ + ফর্ম ফিল (PR #33/#34)
- [x] **২** ডেটাবেস কলাম (এই মাইগ্রেশন) + প্রি-ফ্লাইট ডায়াগনস্টিক
- [x] **৩** ডকুমেন্ট ট্যাবে স্ক্যান এন্ট্রি (`#ocrScanCard` এখন `#documentsSection`-এর ভিতরে): ১০টি পর্যন্ত ছবি → একসাথে স্ক্যান → রিভিউ → **বাছাই করা তথ্য ফর্মে বসান** চাপলেই প্রোফাইল ট্যাবে গিয়ে ঘরগুলো ফোকাস হয়
- [x] **৪** `/api/converter/text`-এ `slot_key` + `client_document_id` গ্রহণ ও সেশন/এক্সট্রাকশনে লেখা (কলাম না থাকলে পুরনো রো শেপে ফলব্যাক)
- [ ] **৫** `confirm` স্ট্যাম্প ব্যবহার করে "ডকুমেন্ট থেকে যা এসেছে" সারাংশ প্রোফাইলে দেখানো

### ক্যারিয়ার প্রোফাইল টেবিল (ইউজারের নিজের স্কিমা)

ইউজারের দেওয়া SQL অনুযায়ী দুটো টেবিল আছে — এগুলোতেই এখন স্ক্যানের সব তথ্য যায়:

| টেবিল | কী থাকে |
| --- | --- |
| `profile_upload_data` | এক ইউজার = এক রো (`user_id` UNIQUE): নাম/পিতা-মাতা/জাতীয়তা/ধর্ম/রক্তের গ্রুপ/বৈবাহিক অবস্থা, NID–জন্ম নিবন্ধন–পাসপোর্ট, মোবাইল–ইমেইল, বর্তমান ও স্থায়ী ঠিকানা (জেলা/উপজেলা/ডাকঘর/পোস্ট কোড), SSC/HSC/স্নাতক/স্নাতকোত্তর (সাল = INTEGER), দক্ষতা, ঘোষণা |
| `profile_work_experiences` | এক প্রোফাইলে অনেক চাকরি: প্রতিষ্ঠান, পদবী, অফিসের ঠিকানা, হতে/পর্যন্ত তারিখ, চলমান কিনা, কাজের বিবরণ |

দুই জায়গা থেকে লেখা হয়:

1. **স্ক্যান → ফর্ম → প্রোফাইল সেভ** (`PUT /api/profile`) — `application_data`-র প্রতিটি ফিল্ড
   ম্যাপ হয়ে `profile_upload_data`-তে যায়, আর স্ক্যানের পাওয়া চাকরির তালিকা
   (`experiences`, ফর্মের hidden ফিল্ডে JSON হিসেবে থাকে) `profile_work_experiences`-এ প্রতি চাকরি = এক রো।
2. **স্ক্যান → নিশ্চিত করে সেভ** (`POST /api/converter/sessions/:id/confirm`) — একই ম্যাপিং, রেসপন্সে
   `uploadData` কী কী লিখল তা জানায়।

নিয়ম: ফাঁকা মান কখনো লেখা হয় না (পুরনো তথ্য মুছে যায় না), সাল/তারিখ টাইপ-চেক করা
(বাংলা অঙ্ক `২০১৮` → `2018`), আর টেবিল/কলাম না থাকলে সেভ ব্যর্থ না হয়ে `uploadData.reason`-এ কারণ জানায়।
দ্বিতীয়বার সেভ করলে প্রোফাইল রো আপডেট হয় ও চাকরির তালিকা replace হয় — ডুপ্লিকেট হয় না।

### ডেটাবেসে সেভ না হলেও স্ক্যান থামে না

`POST /api/converter/text` এখন সেশন/এক্সট্রাকশন লেখা ব্যর্থ হলে (কলাম মিসিং, কনস্ট্রেইন্ট, পারমিশন —
যেকোনো কারণ) স্ক্যান বাতিল করে না: রিভিউ মেমরিতে রেখে ২০১ রেসপন্স দেয়, আর কার্ডের ডায়াগনস্টিক লাইনে
ছোট কোড দেখায় (যেমন `ডেটাবেসে সেভ হয়নি (23514 document_import_sessions_source_check)`)।
অপ্রত্যাশিত ৫০০ হলে রেসপন্সে `diagnostic` ফিল্ডে শুধু ফিঙ্গারপ্রিন্ট যায় (`TypeError: …`,
`sessions-update 23503 …`) — ব্রাউজারে কাঁচা DB মেসেজ বা স্ট্যাক কখনো যায় না, পূর্ণ এরর সার্ভার লগে থাকে।

> নোট: পুরনো সার্ভার-কনভার্টার কার্ড (`#docScanner`) তখনই দেখা যায় যখন `CONVERTER_SERVICE_URL`
> সেট থাকে; প্রোডাকশনে এখন শুধু ব্রাউজার কার্ডটাই দেখায়, তাই দুটো স্ক্যান বাটন একসাথে চোখে পড়ে না।

## ৬. যাচাই

```bash
npm test                 # ৩৬৬ টেস্ট
npm run lint
curl -s /api/ocr/status   # {"ok":true,"ready":true,"missing":[]}
```

ফন্ট: স্ক্যান কার্ড, রিভিউ, ডায়াগনস্টিক আর প্রোফাইল ফর্ম — সব জায়গায় একটাই বাংলা ফন্ট স্ট্যাক
(`--font-bn`), `font-style: normal`, `font-synthesis: none`। আগে কিছু রুল শুধু `Manrope` (ল্যাটিন-ওনলি)
ব্যবহার করত, তাই বাংলা লেখা ব্রাউজারের নিজের বদলি ফন্টে গিয়ে ইটালিক/অন্য ভাষার মতো দেখাচ্ছিল।

স্ক্যান ব্যর্থ হলে কার্ডেই ডায়াগনস্টিক লাইন দেখাবে — `স্ক্যানার <ভার্সন>` + কোন ফাইল কত স্ট্যাটাসে ব্যর্থ,
সেটি স্ক্রিনশটে ধরা পড়বে (ভার্সন না মিললে বোঝা যাবে ব্রাউজারে পুরনো ক্যাশ চলছে)।
