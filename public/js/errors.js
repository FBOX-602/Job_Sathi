/**
 * Customer-facing error text (Bangla first).
 *
 * The API speaks English in its `error` field and carries a stable `code`.
 * The portal is a Bengali-first product, so the browser translates by code and
 * never prints a raw English sentence into the Bangla UI.
 *
 * Loaded before script.js on the dashboard pages and also `require()`-able from
 * Node, so the translation table is unit tested (tests/errors.browser.test.js).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.JobSathiErrors = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const BN = {
    generic: "কিছু একটা সমস্যা হয়েছে — একটু পরে আবার চেষ্টা করুন।",
    network: "ইন্টারনেট সংযোগ বা সার্ভারে সমস্যা হচ্ছে — আবার চেষ্টা করুন।",
    unauthorized: "সেশন শেষ হয়েছে — আবার সাইন-ইন করুন।",
    invalid_token: "সেশন শেষ হয়েছে — আবার সাইন-ইন করুন।",
    forbidden: "এই কাজটি করার অনুমতি নেই।",
    csrf_origin: "অনিরাপদ অনুরোধ ব্লক করা হয়েছে — পেজ রিফ্রেশ করে আবার চেষ্টা করুন।",
    rate_limited: "অনেকবার চেষ্টা করা হয়েছে — কিছুক্ষণ পরে আবার চেষ্টা করুন।",
    payload_too_large: "তথ্য অনেক বড় হয়ে গেছে — একটু ছোট করে দিন।",
    file_too_large: "ফাইলটি নির্ধারিত সীমার চেয়ে বড়।",
    unsupported_type: "এই ধরনের ফাইল গ্রহণ করা হয় না (PDF, JPG বা PNG দিন)।",
    invalid_signature: "ফাইলটি নষ্ট বা ভুয়া মনে হচ্ছে — আবার আপলোড করুন।",
    invalid_document_type: "ডকুমেন্টের ধরন সঠিক নয়।",
    file_missing: "কোনো ফাইল পাওয়া যায়নি — আবার বেছে নিন।",
    network_error: "ইন্টারনেট সংযোগ বা সার্ভারে সমস্যা হচ্ছে — আবার চেষ্টা করুন।",
    backend_unavailable: "সার্ভার এখন কনফিগার করা নেই — অ্যাডমিনকে জানান।",
    storage_unavailable: "ফাইল সংরক্ষণ সার্ভার এখন পাওয়া যাচ্ছে না — অ্যাডমিনকে জানান।",
    drive_unavailable: "Google Drive সংযোগ নেই — অ্যাডমিনকে জানান।",
    drive_upload_failed: "Google Drive-এ ফাইল সেভ করা যায়নি — Drive সংযোগের মেয়াদ শেষ অথবা স্টোরেজ ভরে গেছে। অ্যাডমিনকে জানান।",
    quota_exceeded: "আপনার ডকুমেন্ট সংরক্ষণের সীমা শেষ হয়েছে।",
    invalid_credentials: "ইমেইল বা পাসওয়ার্ড সঠিক নয়।",
    email_not_confirmed: "ইমেইল এখনো যাচাই হয়নি — ইনবক্সের লিংকে ক্লিক করুন।",
    user_exists: "এই ইমেইল দিয়ে আগেই অ্যাকাউন্ট আছে — সাইন-ইন করুন।",
    weak_password: "পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের দিন।",
    converter_disabled: "স্মার্ট স্ক্যানার সার্ভারে চালু করা হয়নি — সাধারণ আপলোড ব্যবহার করুন।",
    converter_unreachable: "ডকুমেন্ট সার্ভারে পৌঁছানো যায়নি — কিছুক্ষণ পর আবার চেষ্টা করুন।",
    converter_timeout: "ডকুমেন্ট প্রসেসিং সময় শেষ — ছোট ফাইল দিয়ে আবার চেষ্টা করুন।",
    converter_failed: "ডকুমেন্ট প্রসেস করা যায়নি — আবার চেষ্টা করুন।",
    converter_bad_response: "ডকুমেন্ট সার্ভিস ভুল উত্তর দিয়েছে — অ্যাডমিনকে জানান।",
    ocr_unavailable: "OCR ইঞ্জিন (Tesseract ben+eng) এখনো ইনস্টল হয়নি — অ্যাডমিনকে জানান।",
    files_missing: "আগে অন্তত একটি ফাইল বেছে নিন।",
    too_many_files: "একবারে সর্বোচ্চ ১০টি ফাইল দেওয়া যাবে।",
    session_not_found: "স্ক্যান সেশনটি পাওয়া যায়নি — নতুন করে স্ক্যান করুন।",
    session_confirmed: "এই সেশন আগেই সেভ হয়েছে — নতুন করে স্ক্যান করুন।",
    nothing_approved: "সেভ করার আগে অন্তত একটি তথ্য নিশ্চিত করুন।",
    nothing_to_save: "নির্বাচিত তথ্যগুলো খালি ছিল — কিছুই সেভ হয়নি।",
    invalid_id: "আইডি সঠিক নয়।",
    invalid_review: "অর্ডার আইডি, রেটিং ও মতামত ঠিকভাবে দিন।",
    duplicate_review: "এই অর্ডারের জন্য আপনি আগেই রিভিউ দিয়েছেন।",
    confirmation_required: "নিশ্চিত করতে DELETE লিখুন।",
    order_not_found: "অর্ডারটি পাওয়া যায়নি।",
    not_found: "অনুরোধ করা তথ্যটি পাওয়া যায়নি।",
    internal_error: "সার্ভারে সমস্যা হয়েছে — একটু পরে আবার চেষ্টা করুন।",
    unexpected_file: "আপলোডে অপ্রত্যাশিত ফিল্ড এসেছে — পেজ রিফ্রেশ করে আবার চেষ্টা করুন।",
    invalid_json: "পাঠানো তথ্য ঠিক নেই — পেজ রিফ্রেশ করে আবার চেষ্টা করুন।",
    database_error: "তথ্য সংরক্ষণে সমস্যা হচ্ছে — কিছুক্ষণ পরে আবার চেষ্টা করুন।",
    query_failed: "তথ্য পড়া যাচ্ছে না — কিছুক্ষণ পরে আবার চেষ্টা করুন।",
    invalid_request: "তথ্যগুলো ঠিকভাবে পূরণ করুন।"
  };

  const EN = {
    generic: "Something went wrong — please try again.",
    network: "The network or server is unreachable — please try again.",
    unauthorized: "Your session has expired — please sign in again.",
    invalid_token: "Your session has expired — please sign in again.",
    forbidden: "You are not allowed to do that.",
    csrf_origin: "Unsafe request blocked — refresh the page and try again.",
    rate_limited: "Too many attempts — please wait a moment.",
    payload_too_large: "That is too much data — please shorten it.",
    file_too_large: "The file is larger than the allowed limit.",
    unsupported_type: "That file type is not accepted (use PDF, JPG or PNG).",
    invalid_signature: "The file looks broken or fake — please upload it again.",
    backend_unavailable: "The server is not configured yet — please contact support.",
    converter_disabled: "The smart scanner is not deployed — use the normal upload.",
    ocr_unavailable: "The OCR engine (Tesseract ben+eng) is not installed yet.",
    files_missing: "Choose at least one file first.",
    too_many_files: "Up to 10 files at a time.",
    session_not_found: "That scan session was not found — please scan again.",
    session_confirmed: "This session was already saved — please scan again.",
    nothing_approved: "Confirm at least one value before saving.",
    nothing_to_save: "The selected values were empty — nothing was saved.",
    sign_in_required: "Please sign in first.",
    internal_error: "The server hit a problem — please try again shortly.",
    database_error: "Saving failed — please try again shortly."
  };

  const PATTERNS = [
    {
      test: /file size must be under (\d+) ?mb/i,
      bn: (m) => `ফাইলটি সর্বোচ্চ ${m[1]} MB হতে হবে।`,
      en: (m) => `The file must be under ${m[1]} MB.`
    },
    {
      test: /file content does not match the declared file type/i,
      bn: () => "ফাইলের ভেতরের তথ্য তার ধরনের সাথে মিলছে না।",
      en: () => "The file content does not match its declared type."
    },
    {
      test: /invalid login credentials/i,
      bn: () => "ইমেইল বা পাসওয়ার্ড সঠিক নয়।",
      en: () => "Invalid email or password."
    },
    {
      test: /email not confirmed/i,
      bn: () => "ইমেইল এখনো যাচাই হয়নি — ইনবক্সের লিংকে ক্লিক করুন।",
      en: () => "Email not confirmed — click the link we emailed you."
    },
    {
      test: /user already registered/i,
      bn: () => "এই ইমেইল দিয়ে আগেই অ্যাকাউন্ট আছে — সাইন-ইন করুন।",
      en: () => "This email is already registered — please sign in."
    },
    {
      test: /password should be at least (\d+)/i,
      bn: (m) => `পাসওয়ার্ড কমপক্ষে ${m[1]} অক্ষরের হতে হবে।`,
      en: (m) => `Password must be at least ${m[1]} characters.`
    },
    {
      test: /failed to fetch|networkerror|load failed|network request failed/i,
      bn: () => BN.network,
      en: () => EN.network
    },
    {
      test: /profile data is too large/i,
      bn: () => "প্রোফাইলের তথ্য অনেক বড় — কয়েকটি ঘর ছোট করুন।",
      en: () => "Profile data is too large — shorten a few fields."
    }
  ];

  function toBnDigits(text) {
    return String(text).replace(/[0-9]/g, (digit) => "০১২৩৪৫৬৭৮৯"[Number(digit)]);
  }

  function isBangla(text) {
    return /[\u0980-\u09FF]/.test(String(text || ""));
  }

  function table(lang) {
    return String(lang || "bn")
      .toLowerCase()
      .startsWith("en")
      ? EN
      : BN;
  }

  /**
   * Turn any thrown value into a message that fits the current UI language.
   * @param {unknown} error
   * @param {{lang?: 'bn'|'en', fallback?: string}} [options]
   */
  function translate(error, options = {}) {
    const messages = table(options.lang);
    const source = error && typeof error === "object" ? error : { message: error };
    const code = source.code || source.errorCode || "";
    const message = String(source.message || "").trim();

    for (const pattern of PATTERNS) {
      const match = message.match(pattern.test);
      if (match) {
        const text = messages === BN ? pattern.bn(match) : pattern.en(match);
        return messages === BN ? toBnDigits(text) : text;
      }
    }

    if (code && messages[code]) return messages[code];
    // An API message that is already Bengali is shown untouched — it was
    // written for this audience (e.g. review/order rules).
    if (isBangla(message)) return message;
    if (options.lang && String(options.lang).toLowerCase().startsWith("en")) {
      return message || options.fallback || messages.generic;
    }
    return options.fallback || messages.generic;
  }

  /**
   * Add the technical code / request id for errors the customer should quote to
   * support (5xx, unexpected uploads). Never includes a raw English sentence.
   */
  function withReference(text, error, lang) {
    const code = String((error && (error.code || error.errorCode)) || "").trim();
    const requestId = String((error && error.requestId) || "").trim();
    if (!code) return text;
    const bn = !String(lang || "bn")
      .toLowerCase()
      .startsWith("en");
    const parts = [`${bn ? "কোড" : "code"}: ${code}`];
    if (requestId && requestId !== "unknown") parts.push(`${bn ? "রিকোয়েস্ট" : "request"}: ${requestId.slice(0, 8)}`);
    return `${text} (${parts.join(" · ")})`;
  }

  const translateWithDigits = (error, options = {}) => translate(error, options);

  function describe(error, options = {}) {
    const text = translate(error, options);
    return options.withCode ? withReference(text, error, options.lang) : text;
  }

  return {
    translate: translateWithDigits,
    describe,
    isBangla,
    toBnDigits,
    MESSAGES: { bn: BN, en: EN },
    PATTERNS
  };
});
