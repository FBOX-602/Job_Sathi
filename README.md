# চাকরি সাথী — Frontend Demo

## চালানো
`index.html` ফাইলটি ব্রাউজারে খুলুন। কোনো build step দরকার নেই।

## কাস্টমাইজ করার আগে
1. `script.js`-এর `contactLinks`-এ নিজের WhatsApp নম্বর (দেশের কোডসহ, + ছাড়া) এবং Telegram username বসান।
2. `jobs` array-এর নমুনা চাকরিগুলো বাস্তব, যাচাইকৃত সরকারি সার্কুলারের তথ্য দিয়ে প্রতিস্থাপন করুন।
3. `official` ফিল্ডে সংশ্লিষ্ট নিয়োগকারী প্রতিষ্ঠানের অফিসিয়াল আবেদন/সার্কুলার লিংক যুক্ত করুন। ডেমোতে ইচ্ছাকৃতভাবে কোনো ভুয়া আবেদন লিংক দেওয়া হয়নি।
4. সাইট লাইভ করার আগে নিরাপদ backend, authentication, consent, privacy policy, file upload validation এবং admin panel তৈরি করুন।

## গুরুত্বপূর্ণ সীমাবদ্ধতা
- এই সংস্করণটি শুধুই HTML/CSS/JavaScript frontend prototype।
- প্রোফাইল তথ্য browser Local Storage-এ থাকে; server-এ যায় না এবং অন্য ডিভাইসে sync হয় না।
- WhatsApp/Telegram কেবল আপনার সাথে যোগাযোগের জন্য; সরকারি আবেদন স্বয়ংক্রিয়ভাবে জমা দেয় না।
- সরকারি চাকরির চূড়ান্ত আবেদন সংশ্লিষ্ট অফিসিয়াল portal-এ জমা দিতে হবে। প্রতিটি circular, eligibility, deadline, fee এবং payment instruction যাচাই করা জরুরি।
- ডেমো চাকরির তথ্য বাস্তব বিজ্ঞপ্তি নয়; প্রকাশের আগে যাচাই করে বদলে দিন।
