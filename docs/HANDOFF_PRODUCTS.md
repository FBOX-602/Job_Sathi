# প্রোডাক্ট ও ক্যাটাগরি ম্যানেজমেন্ট — হ্যান্ডঅফ

তারিখ: ২০২৬-১২-২৪ · ব্র্যাঞ্চ: `arena/50215ee0-job-sathi`

অ্যাডমিন প্যানেল থেকে ক্যাটাগরি ও প্রোডাক্ট যোগ/সম্পাদন/মুছে ফেলা যায়, আর সাইটের
**প্রোডাক্ট** পেজ সেই ডেটা থেকেই কার্ড দেখায় (ক্যাটাগরি অনুযায়ী ফিল্টারসহ)।
কোনো নকল/স্যাম্পল প্রোডাক্ট কোডে নেই — ডেটাবেস খালি থাকলে পেজে সৎভাবে
"এখনো কোনো প্রোডাক্ট যোগ করা হয়নি" নোট দেখায়।

---

## ১) ডেটাবেস (আপনাকে একবার চালাতে হবে)

ফাইল: `supabase/migrations/20261224000001_product_catalog.sql`

Supabase Dashboard → **SQL Editor** → পুরো ফাইল পেস্ট করে **Run**।
স্ক্রিপ্টটি সম্পূর্ণ additive ও idempotent — দুইবার চালালেও কিছু ভাঙে না,
কোনো পুরোনো টেবিল/কলাম/পলিসি মোছে না, কোনো ডেমো ডেটাও ঢোকায় না।

যা তৈরি হয়:

| অবজেক্ট | কাজ |
| --- | --- |
| `public.product_categories` | নাম, নাম (EN), আইকন/ইমোজি, ছবি, সাজানোর ক্রম, সক্রিয় |
| `public.products` | ক্যাটাগরি, নাম, দাম, একক, বিবরণ, ছবি, ব্যাজ, ফিচার্ড, সক্রিয় |
| RLS পলিসি | অ্যানন কী শুধু `is_active = true` রো পড়তে পারে (সাইটের জন্য) |
| `product-images` bucket | পাবলিক রিড, ৪ MB লিমিট, শুধু jpg/png/webp |

যাচাই (read-only):

```sql
select id, name, icon, sort_order, is_active from public.product_categories order by sort_order, id;
select id, category_id, title, price, is_active, image_url from public.products order by sort_order, id;
select id, public from storage.buckets where id = 'product-images';
```

> মাইগ্রেশন না চালালে প্যানেল লোড হওয়ার সময় স্পষ্ট বার্তা দেবে
> (কোড `migration_missing`) — সাইট ভাঙবে না, শুধু খালি তালিকা দেখাবে।

---

## ২) অ্যাডমিন প্যানেল

পেজ: **`/admin-products.html`**

- বাঁ দিকের সাইডবার → **প্রোডাক্ট** গ্রুপ: `প্রোডাক্ট তালিকা`, `নতুন প্রোডাক্ট`,
  `ক্যাটাগরি`; নিচে `সার্কুলার মনিটরিং`, `Teletalk ওয়াচার`, `সাইটে প্রোডাক্ট পেজ`।
- লগইন: গুগল সাইন-ইন (Supabase session) — `ADMIN_EMAILS`-এ থাকা অ্যাকাউন্ট।
  প্রতিটি `/api/admin/*` রুট সার্ভারে `requireAdmin` দিয়ে সুরক্ষিত।
- **ক্যাটাগরি**: নাম (বাধ্যতামূলক), English নাম, আইকন/ইমোজি, ছবি (আপলোড বা লিংক),
  সাজানোর ক্রম, সক্রিয়/লুকানো। লিস্ট থেকে এডিট / লুকান / ডিলিট।
  ক্যাটাগরিতে প্রোডাক্ট থাকলে ডিলিট করতে কনফার্মেশন লাগে (প্রোডাক্টগুলো
  "ক্যাটাগরি ছাড়া" হয়ে যায়, ডেটা হারায় না)।
- **নতুন প্রোডাক্ট**: ক্যাটাগরি ড্রপডাউন, নাম (+English), দাম, দামের একক,
  বিবরণ (+English), ব্যাজ, ছবি, ফিচার্ড, সক্রিয়, ক্রম।
- **প্রোডাক্ট তালিকা**: সার্চ + ক্যাটাগরি ফিল্টার, এডিট / লুকান / ডিলিট।
- সব বদল সাথে সাথে সাইটে যায় (`Cache-Control: max-age=60`, অর্থাৎ সর্বোচ্চ
  ১ মিনিট পর; হার্ড রিফ্রেশে সাথে সাথে)।

### ছবি আপলোড
- jpg / png / webp, সর্বোচ্চ ৪ MB; ফাইলের আসল ম্যাজিক-বাইট যাচাই হয়।
- স্টোরেজ: Supabase Storage bucket `product-images` → পাবলিক URL।
- ব্যর্থ হলে (bucket নেই) প্যানেল বার্তা দেখাবে; তখন চাইলে **ছবির লিংক**
  ফিল্ডে সরাসরি http(s) URL বসিয়ে সেভ করা যায়।
- পাবলিক সাইটের CSP-তে `img-src` এখন `https:` সাপোর্ট করে (আগে শুধু self/data/blob),
  তাই Supabase বা অন্য হোস্টের ছবিও দেখাবে।

---

## ৩) API সারফেস

পাবলিক (ক্যাশে ৬০ সেকেন্ড, অ্যানন ফলব্যাক সহ):

| Method | Path | রেসপন্স |
| --- | --- | --- |
| GET | `/api/products?category=<id>&featured=1` | `{ products: [...], categories: [...] }` |
| GET | `/api/product-categories` | `{ categories: [...] }` |

অ্যাডমিন (`Authorization: Bearer <supabase access token>` + ADMIN_EMAILS):

| Method | Path | কাজ |
| --- | --- | --- |
| GET | `/api/admin/products` | পুরো ক্যাটালগ (লুকানো রো সহ) + storage অবস্থা |
| POST | `/api/admin/product-categories` | নতুন ক্যাটাগরি |
| PATCH | `/api/admin/product-categories/:id` | আপডেট (partial) |
| DELETE | `/api/admin/product-categories/:id?force=1` | ডিলিট (প্রোডাক্ট থাকলে force) |
| POST | `/api/admin/products` | নতুন প্রোডাক্ট |
| PATCH | `/api/admin/products/:id` | আপডেট (partial) |
| DELETE | `/api/admin/products/:id` | ডিলিট |
| POST | `/api/admin/products/image` | raw body `image/png` → `{ url }` |

ত্রুটি সবক্ষেত্রেই `{ error: "বার্তা", code, requestId }` আকারে; নিরাপদ
অপারেটর-বার্তা (মাইগ্রেশন/স্টোরেজ) ৫xx হলেও দেখানো হয় (`alwaysExpose`)।
প্রতিটি লেখা `admin_activity_logs`-এ অডিট হয় (`product_create`, `product_update`,
`product_category_delete` ইত্যাদি)।

---

## ৪) ফাইল ম্যাপ

| ফাইল | কাজ |
| --- | --- |
| `supabase/migrations/20261224000001_product_catalog.sql` | টেবিল + RLS + bucket |
| `lib/products.js` | ভ্যালিডেশন, ম্যাপিং, ম্যাজিক-বাইট (pure, টেস্টেড) |
| `routes/productRoutes.js` | পাবলিক + অ্যাডমিন রুট, ইমেজ আপলোড |
| `public/admin-products.html` / `public/js/admin-products.js` | অ্যাডমিন UI |
| `public/products.html` + `public/script.js` (→ `loadProductsPage`) | পাবলিক প্রোডাক্ট পেজ |
| `public/style.css` (শেষে "products" সেকশন) | কার্ড, ফিল্টার, খালি অবস্থা |
| `app.js` | রুট রেজিস্ট্রেশন, `PUBLIC_FILES`-এ নতুন পেজ, CSP `img-src https:` |
| `tests/products.test.js`, `tests/products.api.test.js`, `tests/products.dom.test.js` | ২৩টি চেক |
| `tests/helpers/fakeSupabase.js` | numeric-id টেবিল সাপোর্ট |

---

## ৫) সীমা ও পরের কাজ

- `price` পূর্ণসংখ্যা (৳), দশমিক নয় — প্রয়োজন হলে `numeric` করতে হবে (`check` বদলে)।
- কার্ট/চেকআউট এখনো শুধু চাকরির বিজ্ঞপ্তির জন্য; প্রোডাক্ট "অর্ডার করুন"
  বাটনটি WhatsApp-এ প্রি-ফিল্ড মেসেজ পাঠায়। চাইলে পরে প্রোডাক্টকে
  `payment_orders.items`-এ যোগ করা যাবে।
- ছবি ডিলিট করলে Storage-এ ফাইলটি থেকে যায় (সরাতে চাইলে আলাদা cleanup job)।
- ক্যাটাগরি নাম unique (case-insensitive) — একই নামে দুটি বানানো যাবে না।
- `product_images` বাকেট পলিসি: পাবলিক রিড; আপলোড শুধু সার্ভিস রোল (সার্ভার) থেকে।
