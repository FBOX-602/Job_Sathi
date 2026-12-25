# MarkItDown PoC — কেন এটা এখন ইন্টিগ্রেট করা হচ্ছে না

এই ফোল্ডারটি একটি **পরীক্ষা**, প্রোডাকশন কোড নয়। সাইটের স্ক্যান পাইপলাইন
(`public/js/ocrScanner.js`, `lib/textParser.js`, `routes/converterRoutes.js`) এই
PR-এ **কিছুই বদলায়নি**।

- পূর্ণ ফলাফল ও সিদ্ধান্ত: [`results.md`](results.md)
- কাঁচা মাপ: [`benchmark-results.json`](benchmark-results.json)

## এক নজরে

| | pdf.js (আজকের পথ) | MarkItDown |
|---|---|---|
| NID (বাংলা) | ১২ ফিল্ড, ২৩ ms | ১২ ফিল্ড, ৫৬ ms |
| SSC মার্কশিট | ৮ ফিল্ড, টেবিল ফ্ল্যাট | ৮ ফিল্ড, **৪টি Markdown টেবিল** |
| CV (৩ চাকরি) | ১৫ ফিল্ড, ৯৮ ms | ১৫ ফিল্ড, ৭১ ms |
| স্ক্যান করা নথি | Tesseract `ben+eng` | **কোনো OCR নেই** |
| কোথায় চলে | ব্যবহারকারীর ব্রাউজার | Python সার্ভার (৪২৯MB) |

**সিদ্ধান্ত:** ফিল্ড এক্সট্রাকশনে কোনো পরিমাপযোগ্য উন্নতি নেই, স্ক্যান করা নথিতে
কোনো ভূমিকাই নেই, আর নথি সার্ভারে পাঠাতে হবে — তাই ইন্টিগ্রেশন নয়।
একমাত্র আসল সুবিধা (টেবিল স্ট্রাকচার) আমাদের পার্সার এখন ব্যবহার করে না।

## ফাইল

| ফাইল | কাজ |
|---|---|
| `fixtures/generate_fixtures.py` | বাংলা+ইংরেজি নমুনা PDF/DOCX/XLSX তৈরি করে (Noto Sans Bengali, OFL) |
| `bench_pdfjs.mjs` | সাইটের প্রোডাকশন `pdf.min.mjs` দিয়ে টেক্সট এক্সট্রাকশন |
| `bench_markitdown.py` | MarkItDown (শুধু লোকাল কনভার্টার) দিয়ে একই কাজ |
| `parse.mjs` | সাইটের আসল পার্সার (`lib/textParser.js`) চালায় |
| `compare.mjs` | দুটো পথের তুলনা → `benchmark-results.json` |
| `requirements-poc.txt` | PoC-তে ঠিক কোন ভার্সনগুলো ব্যবহৃত |

`public/js/ocr/pdf/` ও `lib/` শুধু **পড়া** হয়েছে — লেখা হয়নি।
