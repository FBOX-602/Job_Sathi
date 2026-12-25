/**
 * In-browser document scanner: reads NID / birth certificate / certificate /
 * CV photos with tesseract.js and fills the profile form.
 *
 * Everything (image, OCR engine, language data) stays on the customer's device —
 * only the recognised text is posted to `/api/converter/text`, and the server
 * keeps the extracted fields, never the picture.
 *
 * No build step, no CDN: the engine, its WASM core and the `ben`/`eng`
 * language data are served from `/js/ocr/`.
 *
 * UMD so the pure helpers can be unit tested from Node.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.JobSathiOcr = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Bumped whenever the scanner ships, so a support screenshot proves which
  // build the customer's browser actually loaded (stale caches are common).
  var VERSION = '20261228d';
  var BASE = '/js/ocr/';
  var LANGS = 'ben+eng';
  var MAX_FILES = 10; // matches the /api/converter/text cap
  var MAX_BYTES = 8 * 1024 * 1024;
  var MAX_PDF_BYTES = 20 * 1024 * 1024;
  var MAX_SIDE = 1800;
  var MAX_PDF_PAGES = 30; // one upload, still bounded
  // A PDF page whose text layer is shorter than this is treated as a scan and
  // rendered + OCR'd instead of trusting a nearly empty text layer.
  var MIN_TEXT_LAYER_CHARS = 60;

  // wasm-feature-detect's SIMD probe: 1-byte module using v128 ops.
  var SIMD_PROBE = [
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11
  ];

  var STATUS_TEXT = {
    'reading pdf': 'PDF পড়া হচ্ছে',
    'loading tesseract core': 'OCR ইঞ্জিন প্রস্তুত হচ্ছে',
    'initializing tesseract': 'OCR ইঞ্জিন চালু হচ্ছে',
    'loading language traineddata': 'বাংলা ও ইংরেজি ভাষা ডেটা লোড হচ্ছে',
    'initializing api': 'ভাষা সেট করা হচ্ছে',
    'recognizing text': 'টেক্সট পড়া হচ্ছে'
  };

  var ERROR_TEXT = {
    rate_limited: 'অনেকবার চেষ্টা হয়েছে — কিছুক্ষণ পরে আবার করুন।',
    csrf_origin: 'নিরাপত্তার কারণে অনুরোধটি আটকে গেছে — পেজ রিফ্রেশ করে আবার চেষ্টা করুন।',
    converter_disabled: 'ডকুমেন্ট স্ক্যান সার্ভারে বন্ধ আছে — অ্যাডমিনকে জানান।',
    internal_error: 'সার্ভারে সমস্যা হয়েছে — একটু পরে আবার চেষ্টা করুন।',
    ocr_recognize: 'ছবি থেকে লেখা পড়া যায়নি — ভালো আলোয় সোজা করে আবার তুলুন।',
    documents_missing: 'আগে অন্তত একটি ছবি দিন।',
    too_many_files: 'একবারে সর্বোচ্চ ' + MAX_FILES + 'টি ছবি দেওয়া যাবে।',
    file_too_large: 'ছবিটি অনেক বড় — ৮ MB-এর কম ছবি দিন।',
    text_too_long: 'খুব বেশি টেক্সট — কয়েকটি ছবি দিয়ে আবার চেষ্টা করুন।',
    no_text: 'ছবি থেকে কোনো লেখা পাওয়া যায়নি — ভালো আলোয় সোজা করে আবার তুলুন।',
    unauthorized: 'আগে Google দিয়ে সাইন-ইন করুন।',
    ocr_unavailable: 'এই ব্রাউজারে OCR চালু করা যায়নি। Chrome বা নতুন ব্রাউজার দিয়ে চেষ্টা করুন।'
  };

  function simdSupported(wasm) {
    try {
      if (!wasm || typeof wasm.validate !== 'function') return false;
      return Boolean(wasm.validate(new Uint8Array(SIMD_PROBE)));
    } catch (error) {
      return false;
    }
  }

  /**
   * tesseract.js only downloads traineddata when `langPath` is an absolute
   * http(s) URL — a relative path silently falls back to the IndexedDB cache
   * and every scan dies with "Not found in cache". Always hand it a full URL.
   */
  function absoluteBase(base, origin) {
    var prefix = String(base || BASE).replace(/^\/+|\/+$/g, '');
    var host = origin ? String(origin).replace(/\/+$/, '') : '';
    if (/^https?:/i.test(prefix)) return prefix + '/';
    return (host ? host + '/' : '/') + prefix + '/';
  }

  /** SIMD core is ~30% faster; the plain LSTM core is the fallback. */
  function corePathFor(base, hasSimd) {
    var prefix = absoluteBase(base);
    return prefix + (hasSimd ? 'tesseract-core-simd-lstm.wasm.js' : 'tesseract-core-lstm.wasm.js');
  }

  function workerOptions(base, hasSimd, onProgress, origin, extra) {
    var prefix = absoluteBase(base, origin);
    var options = {
      workerPath: prefix + 'worker.min.js',
      corePath: prefix + (hasSimd ? 'tesseract-core-simd-lstm.wasm.js' : 'tesseract-core-lstm.wasm.js'),
      langPath: prefix.replace(/\/+$/, ''),
      gzip: true,
      // Keep the language packs in IndexedDB: 4.3 MB on a slow phone is
      // expensive, and a second scan should not download them again.
      cacheMethod: 'write',
      logger: typeof onProgress === 'function' ? onProgress : undefined
    };
    return extra ? Object.assign(options, extra) : options;
  }

  var ASSET_HINTS = {
    server: 'সার্ভারে OCR ইঞ্জিন ফাইল নেই — ডিপ্লয়ে অসম্পূর্ণ',
    worker: 'OCR ইঞ্জিনের ফাইল (worker.min.js) সার্ভার থেকে আসছে না',
    core: 'OCR ইঞ্জিনের WASM ফাইল আসছে না',
    ben: 'বাংলা ভাষার ডেটা (ben) আসছে না',
    eng: 'ইংরেজি ভাষার ডেটা (eng) আসছে না'
  };

  /** One Bangla sentence naming exactly which asset failed, plus its status. */
  function summarizeFailures(checks) {
    return (checks || [])
      .filter(function (check) {
        return check && !check.ok;
      })
      .map(function (check) {
        return (ASSET_HINTS[check.id] || check.id) + ' [' + check.id + ' ' + (check.detail || '0') + ']';
      })
      .join(' · ');
  }

  function progressText(message, index, total) {
    var info = message || {};
    var label = STATUS_TEXT[info.status] || 'ছবি প্রসেস হচ্ছে';
    var percent = typeof info.progress === 'number' ? Math.round(info.progress * 100) : null;
    var where = total > 1 && index ? ' (' + index + '/' + total + ')' : '';
    return label + where + (percent === null ? '' : ' — ' + percent + '%');
  }

  function errorText(code, fallback, raw) {
    if (ERROR_TEXT[code]) return ERROR_TEXT[code];
    var detail = String(raw || '');
    if (/Network error while fetching/i.test(detail)) {
      return 'OCR-এর ভাষার ডেটা নামানো যায়নি — ইন্টারনেট দেখে আবার চেষ্টা করুন।';
    }
    if (/Not found in cache/i.test(detail)) {
      return 'OCR ভাষার ডেটা পাওয়া যায়নি — পেজ রিফ্রেশ করে আবার চেষ্টা করুন।';
    }
    if (/TesseractCore|importScripts|Worker|wasm|WebAssembly/i.test(detail)) {
      return 'ব্রাউজার OCR ইঞ্জিন চালু করতে দেয়নি — Chrome-এ খুলে আবার চেষ্টা করুন।';
    }
    if (/Image could not be read/i.test(detail)) {
      return 'ছবিটি পড়া যায়নি — JPG বা PNG ছবি দিন।';
    }
    return fallback || 'কিছু একটা সমস্যা হয়েছে — আবার চেষ্টা করুন।';
  }

  /** `<input type="date">` only accepts yyyy-mm-dd. */
  function dateValue(value) {
    var text = String(value || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  }

  /**
   * Write extracted fields into the real form.
   * Only empty inputs are written: an answer the customer already typed is
   * never overwritten, and blank values are never written.
   */
  function fillForm(form, fields) {
    var result = { filled: [], kept: [], unknown: [] };
    if (!form || !fields) return result;
    Object.keys(fields).forEach(function (key) {
      var entry = fields[key];
      var value = entry && typeof entry === 'object' ? entry.value : entry;
      value = value === undefined || value === null ? '' : String(value).trim();
      var element = form.elements ? form.elements[key] : null;
      // Radio groups come back as a collection; a <select> has a .length too.
      var grouped = element && element.tagName !== 'SELECT' && element.length > 1;
      if (!element || grouped) {
        result.unknown.push(key);
        return;
      }
      if (!value || element.disabled || element.type === 'hidden' || element.type === 'checkbox') return;

      if (element.tagName === 'SELECT') {
        var matched = '';
        for (var i = 0; i < element.options.length; i += 1) {
          var option = element.options[i];
          var text = String(option.textContent || '').trim();
          if (
            option.value.toLowerCase() === value.toLowerCase() ||
            text.toLowerCase() === value.toLowerCase() ||
            text.toLowerCase().indexOf(value.toLowerCase()) === 0
          ) {
            matched = option.value;
            break;
          }
        }
        if (!matched) {
          result.unknown.push(key);
          return;
        }
        var currentSelect = String(element.value || '');
        if (currentSelect && currentSelect !== matched) {
          result.kept.push(key);
          return;
        }
        element.value = matched;
      } else if (element.type === 'date') {
        var iso = dateValue(value);
        if (!iso) {
          result.unknown.push(key);
          return;
        }
        if (element.value && element.value !== iso) {
          result.kept.push(key);
          return;
        }
        element.value = iso;
      } else {
        if (String(element.value || '').trim() && element.value.trim() !== value) {
          result.kept.push(key);
          return;
        }
        element.value = value;
      }

      element.setAttribute('data-ocr-filled', '1');
      element.classList.add('ocr-filled');
      result.filled.push(key);
    });
    return result;
  }

  function statusBadge(status) {
    if (status === 'found') return { key: 'found', text: 'পাওয়া গেছে' };
    if (status === 'conflict') return { key: 'conflict', text: 'দুই ডকুমেন্টে আলাদা' };
    if (status === 'review') return { key: 'review', text: 'যাচাই করুন' };
    return { key: 'missing', text: 'পাওয়া যায়নি' };
  }

  function isPdf(file) {
    var type = String((file && file.type) || '');
    var name = String((file && file.name) || '');
    return type === 'application/pdf' || /\.pdf$/i.test(name);
  }

  /** Images we can decode in a canvas, plus PDF documents. */
  function acceptFile(file) {
    if (!file) return 'invalid_signature';
    if (isPdf(file)) {
      if (file.size > MAX_PDF_BYTES) return 'file_too_large';
      return '';
    }
    if (file.size > MAX_BYTES) return 'file_too_large';
    var type = String(file.type || '');
    if (type && !/^image\/(jpeg|jpg|png|webp|bmp)$/i.test(type)) return 'unsupported_type';
    return '';
  }

  function buildError(code, message, status, diagnostic) {
    var error = new Error(message || code);
    error.code = code;
    error.status = status || 0;
    error.diagnostic = diagnostic || '';
    return error;
  }

  function parseJsonResponse(res) {
    return res.text().then(function (body) {
      var json = {};
      try {
        json = body ? JSON.parse(body) : {};
      } catch (error) {
        json = {};
      }
      if (!res.ok) throw buildError(json.code || 'request_failed', json.error || '', res.status, json.diagnostic);
      return json;
    });
  }

  /** Browser-only part: lazy engine load, image clean-up, OCR, POST, fill. */
  function mount(win, doc) {
    var card = doc.getElementById('ocrScanCard');
    if (!card) return null;

    var input = doc.getElementById('ocrScanInput');
    var pick = doc.getElementById('ocrPickBtn');
    var statusEl = doc.getElementById('ocrScanStatus');
    var bar = doc.getElementById('ocrScanBar');
    var reviewEl = doc.getElementById('ocrScanReview');
    var applyBtn = doc.getElementById('ocrScanApply');
    var resetBtn = doc.getElementById('ocrScanReset');
    var hintEl = doc.getElementById('ocrScanSaveHint');
    var diagEl = doc.getElementById('ocrScanDiag');
    var diagBox = doc.getElementById('ocrDiagBox');
    var diagStages = doc.getElementById('ocrDiagStages');
    var diagDownload = doc.getElementById('ocrDiagDownload');
    var lastDiagnostics = null;
    var lastScannedDocs = [];
    var lastMapping = null;
    var form = doc.getElementById('profileForm');
    var engine = null;
    var busy = false;
    var draft = null;
    var origin = (win.location && win.location.origin) || '';
    var baseUrl = absoluteBase(BASE, origin);
    var engineScript = null;

    function say(text, tone) {
      if (!statusEl) return;
      statusEl.hidden = !text;
      statusEl.textContent = text || '';
      statusEl.setAttribute('data-tone', tone || '');
    }

    function setBar(percent) {
      if (!bar) return;
      bar.style.width = Math.max(0, Math.min(100, percent)) + '%';
    }

    function loadScript(src) {
      return new Promise(function (resolve, reject) {
        var tag = doc.createElement('script');
        tag.src = src;
        tag.async = true;
        tag.onload = resolve;
        tag.onerror = function () {
          reject(buildError('ocr_unavailable', 'OCR engine failed to load'));
        };
        doc.head.appendChild(tag);
      });
    }

    function ensureEngine(onProgress) {
      if (engine) {
        if (engine.setLogger) engine.setLogger(onProgress);
        return Promise.resolve(engine);
      }
      say('OCR প্রস্তুত হচ্ছে (প্রথমবার কিছুটা সময় লাগে)…');
      var start = win.Tesseract
        ? Promise.resolve()
        : (engineScript = engineScript || loadScript(baseUrl + 'tesseract.min.js'))
            .catch(function (error) {
              engineScript = null;
              throw error && error.code ? error : buildError('ocr_unavailable', 'OCR engine failed to load');
            });

      return start
        .then(function () {
          if (!win.Tesseract) throw buildError('ocr_unavailable', 'OCR engine missing');
          var hasSimd = simdSupported(win.WebAssembly);
          // Three attempts, cheapest difference first. A blocked blob worker or
          // a half-deployed language pack must not kill the whole scan: English
          // alone still reads names, numbers and dates.
          var attempts = [
            { langs: LANGS, extra: null },
            { langs: LANGS, extra: { workerBlobURL: false } },
            { langs: 'eng', extra: { workerBlobURL: false } }
          ];
          function attempt(index) {
            var plan = attempts[index];
            var options = workerOptions(baseUrl, hasSimd, onProgress, origin, plan.extra);
            return win.Tesseract.createWorker(plan.langs, 1, options).catch(function (error) {
              if (index + 1 >= attempts.length) throw error;
              return attempt(index + 1);
            });
          }
          return attempt(0);
        })
        .then(function (created) {
          engine = created;
          return created;
        })
        .catch(function (error) {
          engine = null;
          if (error && error.code) throw error;
          throw buildError('ocr_unavailable', (error && error.message) || 'OCR engine failed');
        });
    }

    /** Grayscale + contrast: phone photos of laminated cards are low contrast. */
    function enhance(canvas) {
      var ctx = canvas.getContext('2d');
      var pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
      var data = pixels.data;
      for (var i = 0; i < data.length; i += 4) {
        var grey = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        grey = (grey - 128) * 1.25 + 128;
        data[i] = data[i + 1] = data[i + 2] = grey < 0 ? 0 : grey > 255 ? 255 : grey;
      }
      ctx.putImageData(pixels, 0, 0);
      return canvas;
    }

    /** Otsu threshold: the second opinion for washed-out or shadowed photos. */
    function binarize(source) {
      var canvas = doc.createElement('canvas');
      canvas.width = source.width;
      canvas.height = source.height;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(source, 0, 0);
      var pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
      var data = pixels.data;
      var histogram = new Array(256).fill(0);
      for (var i = 0; i < data.length; i += 4) {
        var grey = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
        data[i] = data[i + 1] = data[i + 2] = grey;
        histogram[grey] += 1;
      }
      var total = data.length / 4;
      var sum = 0;
      for (var level = 0; level < 256; level += 1) sum += level * histogram[level];
      var sumBackground = 0;
      var weightBackground = 0;
      var best = 0;
      var threshold = 128;
      for (var t = 0; t < 256; t += 1) {
        weightBackground += histogram[t];
        if (!weightBackground) continue;
        var weightForeground = total - weightBackground;
        if (!weightForeground) break;
        sumBackground += t * histogram[t];
        var meanBackground = sumBackground / weightBackground;
        var meanForeground = (sum - sumBackground) / weightForeground;
        var between = weightBackground * weightForeground * Math.pow(meanBackground - meanForeground, 2);
        if (between > best) {
          best = between;
          threshold = t;
        }
      }
      for (var j = 0; j < data.length; j += 4) {
        var value = data[j] > threshold ? 255 : 0;
        data[j] = data[j + 1] = data[j + 2] = value;
      }
      ctx.putImageData(pixels, 0, 0);
      return canvas;
    }

    /**
     * Estimate skew on a small copy, then rotate the real canvas back.
     *
     * A phone photo of a certificate is usually 1–6° off; Tesseract loses whole
     * lines at that angle, which is why only a couple of fields survived.
     */
    function deskew(canvas) {
      var width = 480;
      var scale = width / canvas.width;
      var height = Math.max(1, Math.round(canvas.height * scale));
      var small = doc.createElement('canvas');
      small.width = width;
      small.height = height;
      var sctx = small.getContext('2d');
      sctx.drawImage(canvas, 0, 0, width, height);
      var pixels = sctx.getImageData(0, 0, width, height);
      var data = pixels.data;
      var binary = new Uint8Array(width * height);
      for (var i = 0, p = 0; i < data.length; i += 4, p += 1) {
        var grey = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        binary[p] = grey < 140 ? 1 : 0;
      }

      function score(angle) {
        var rad = (angle * Math.PI) / 180;
        var cos = Math.cos(rad);
        var sin = Math.sin(rad);
        var rows = new Uint16Array(height);
        for (var y = 0; y < height; y += 1) {
          for (var x = 0; x < width; x += 1) {
            if (!binary[y * width + x]) continue;
            var ry = Math.round(-sin * (x - width / 2) + cos * (y - height / 2) + height / 2);
            if (ry >= 0 && ry < height) rows[ry] += 1;
          }
        }
        var mean = 0;
        for (var k = 0; k < height; k += 1) mean += rows[k];
        mean /= height;
        var variance = 0;
        for (var m = 0; m < height; m += 1) variance += Math.pow(rows[m] - mean, 2);
        return variance;
      }

      var bestAngle = 0;
      var bestScore = -1;
      for (var angle = -7; angle <= 7; angle += 1) {
        var value = score(angle);
        if (value > bestScore) {
          bestScore = value;
          bestAngle = angle;
        }
      }
      if (bestAngle === 0) return canvas;

      var rotated = doc.createElement('canvas');
      rotated.width = canvas.width;
      rotated.height = canvas.height;
      var ctx = rotated.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, rotated.width, rotated.height);
      ctx.translate(rotated.width / 2, rotated.height / 2);
      ctx.rotate((bestAngle * Math.PI) / 180);
      ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
      rotated.__skew = bestAngle;
      return rotated;
    }

    // Words that only appear on a readable profile document: a variant that
    // recognises more of them is the variant worth keeping.
    var OCR_KEYWORDS = [
      'name', 'father', 'mother', 'birth', 'date', 'nid', 'national', 'address', 'village',
      'district', 'mobile', 'blood', 'gender', 'board', 'roll', 'registration', 'gpa', 'result',
      'university', 'college', 'school', 'organization', 'designation', 'experience', 'name',
      'নাম', 'পিতা', 'মাতা', 'জন্ম', 'তারিখ', 'ঠিকানা', 'গ্রাম', 'জেলা', 'রক্ত', 'লিঙ্গ',
      'বোর্ড', 'রোল', 'ফলাফল', 'বিশ্ববিদ্যালয়', 'প্রতিষ্ঠান', 'পদবী', 'মোবাইল', 'পরিচয়পত্র'
    ];

    function keywordScore(text) {
      var low = String(text || '').toLowerCase();
      var hits = 0;
      for (var i = 0; i < OCR_KEYWORDS.length; i += 1) {
        if (low.indexOf(OCR_KEYWORDS[i]) !== -1) hits += 1;
      }
      return hits;
    }

    /**
     * OCR up to two variants of the same page and keep the one that read more
     * of the document (plain text and word confidences are compared).
     */
    function recognizeBest(worker, canvases) {
      var results = [];
      var chain = Promise.resolve();
      canvases.forEach(function (canvas) {
        chain = chain.then(function () {
          return worker
            .recognize(canvas)
            .then(function (result) {
              var text = result && result.data ? String(result.data.text || '') : '';
              results.push({
                text: text,
                score: keywordScore(text),
                chars: text.trim().length,
                confidence: (result && result.data && result.data.confidence) || 0
              });
            })
            .catch(function (error) {
              results.push({ text: '', score: -1, chars: 0, confidence: 0, error: (error && error.message) || 'failed' });
            });
        });
      });
      return chain.then(function () {
        results.sort(function (a, b) {
          if (b.score !== a.score) return b.score - a.score;
          return b.chars - a.chars;
        });
        var best = results[0] || { text: '', score: 0, chars: 0, confidence: 0 };
        best.variants = results.map(function (item) {
          return { score: item.score, chars: item.chars, confidence: Math.round(item.confidence || 0) };
        });
        return best;
      });
    }

    function preprocess(file) {
      return new Promise(function (resolve, reject) {
        var url = win.URL.createObjectURL(file);
        var image = new win.Image();
        image.onload = function () {
          try {
            var scale = Math.min(1, MAX_SIDE / Math.max(image.width, image.height));
            var canvas = doc.createElement('canvas');
            canvas.width = Math.max(1, Math.round(image.width * scale));
            canvas.height = Math.max(1, Math.round(image.height * scale));
            canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
            win.URL.revokeObjectURL(url);
            resolve(enhance(deskew(canvas)));
          } catch (error) {
            win.URL.revokeObjectURL(url);
            reject(error);
          }
        };
        image.onerror = function () {
          win.URL.revokeObjectURL(url);
          reject(buildError('unsupported_type', 'Image could not be read'));
        };
        image.src = url;
      });
    }

    /** pdf.js is served from /js/ocr/pdf/ — never from a CDN. */
    var pdfjsPromise = null;
    function loadPdfjs() {
      if (pdfjsPromise) return pdfjsPromise;
      pdfjsPromise = import(BASE + 'pdf/pdf.min.mjs')
        .then(function (lib) {
          if (lib && lib.GlobalWorkerOptions) {
            lib.GlobalWorkerOptions.workerSrc = BASE + 'pdf/pdf.worker.min.mjs';
          }
          return lib;
        })
        .catch(function (error) {
          pdfjsPromise = null;
          throw buildError('pdf_engine_failed', (error && error.message) || 'pdf engine failed');
        });
      return pdfjsPromise;
    }

    /** One page's embedded text, in reading order (digital PDFs need no OCR). */
    function pageText(textContent) {
      var items = (textContent && textContent.items) || [];
      var rows = [];
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i];
        if (!item || typeof item.str !== 'string') continue;
        var text = item.str;
        if (!text.trim() && !item.hasEOL) continue;
        var tr = item.transform || [];
        var x = typeof tr[4] === 'number' ? tr[4] : i;
        var y = typeof tr[5] === 'number' ? tr[5] : 0;
        var row = null;
        for (var r = 0; r < rows.length; r += 1) {
          if (Math.abs(rows[r].y - y) <= 3.5) {
            row = rows[r];
            break;
          }
        }
        if (!row) {
          row = { y: y, parts: [] };
          rows.push(row);
        }
        row.parts.push({ x: x, str: text, w: item.width || 0 });
      }
      rows.sort(function (a, b) { return b.y - a.y; });
      return rows.map(function (row) {
        row.parts.sort(function (a, b) { return a.x - b.x; });
        var line = '';
        var prevEnd = null;
        for (var p = 0; p < row.parts.length; p += 1) {
          var part = row.parts[p];
          if (prevEnd !== null && part.x - prevEnd > 2 && line && !/s$/.test(line) && !/^s/.test(part.str)) {
            line += ' ';
          }
          line += part.str;
          prevEnd = part.x + (part.w || 0);
        }
        return line.replace(/[ 	]+/g, ' ').trim();
      }).filter(Boolean).join('\n');
    }

    /** Render one page to a canvas, scaled so the short side is readable. */
    function renderPage(page) {
      var base = page.getViewport({ scale: 1 });
      var scale = Math.min(3, Math.max(1, MAX_SIDE / Math.max(base.width, base.height)));
      var viewport = page.getViewport({ scale: scale });
      var canvas = doc.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      var ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return page.render({ canvasContext: ctx, viewport: viewport }).promise.then(function () {
        return canvas;
      });
    }

    /**
     * Read a PDF page by page.
     *
     * Digital pages keep their embedded text; a page with almost no text layer
     * (a scan) is rendered and OCR'd instead. One failing page never stops the
     * rest — it is logged in `pages` and the document continues.
     */
    function readPdf(file, onStage, recognize) {
      return file.arrayBuffer().then(function (buffer) {
        return loadPdfjs().then(function (lib) {
          var loading = lib.getDocument({
            data: new Uint8Array(buffer),
            isEvalSupported: false,
            useSystemFonts: true
          });
          return loading.promise.then(function (pdf) {
            var total = Math.min(pdf.numPages, MAX_PDF_PAGES);
            var pages = [];
            var texts = [];
            var chain = Promise.resolve();
            for (var number = 1; number <= total; number += 1) {
              chain = chain.then(
                (function (pageNumber) {
                  return function () {
                    onStage('পৃষ্ঠা ' + pageNumber + '/' + total + ' পড়া হচ্ছে', (pageNumber - 1) / total);
                    return pdf
                      .getPage(pageNumber)
                      .then(function (page) {
                        return page.getTextContent().then(function (content) {
                          var embedded = pageText(content).trim();
                          if (embedded.length >= MIN_TEXT_LAYER_CHARS) {
                            pages.push({ page: pageNumber, method: 'text-layer', chars: embedded.length });
                            texts.push('--- PAGE ' + pageNumber + ' ---\n' + embedded);
                            return null;
                          }
                          return renderPage(page)
                            .then(function (canvas) {
                              return recognize(enhance(canvas));
                            })
                            .then(function (result) {
                              var text = result && result.data ? String(result.data.text || '') : '';
                              pages.push({ page: pageNumber, method: 'ocr', chars: text.trim().length });
                              texts.push('--- PAGE ' + pageNumber + ' ---\n' + text);
                            });
                        });
                      })
                      .catch(function (error) {
                        // Keep going: log the page, lose only that page.
                        console.error('[ocr] page', pageNumber, error && error.message);
                        pages.push({ page: pageNumber, method: 'failed', chars: 0, error: 'page_failed' });
                      });
                  };
                })(number)
              );
            }
            return chain.then(function () {
              pdf.destroy();
              return { text: texts.join('\n\n'), pages: pages };
            });
          });
        });
      });
    }

    function probe(url) {
      return win
        .fetch(url, { method: 'HEAD', cache: 'no-store' })
        .then(function (res) {
          return { ok: res.ok, status: res.status };
        })
        .catch(function () {
          return { ok: false, status: 0 };
        });
    }

    function preflight() {
      var hasSimd = simdSupported(win.WebAssembly);
      var checks = [];
      var server = win
        .fetch('/api/ocr/status', { cache: 'no-store' })
        .then(function (res) {
          return res.ok ? res.json() : null;
        })
        .catch(function () {
          return null;
        });

      return server
        .then(function (info) {
          if (info) {
            checks.push({
              id: 'server',
              ok: info.ready !== false,
              detail: (info.missing || []).length ? info.missing.join(' ') : 'ok'
            });
          }
          var assets = [
            ['worker', baseUrl + 'worker.min.js'],
            ['core', corePathFor(baseUrl, hasSimd)],
            ['ben', baseUrl + 'ben.traineddata.gz'],
            ['eng', baseUrl + 'eng.traineddata.gz']
          ];
          return assets.reduce(function (chain, asset) {
            return chain.then(function () {
              return probe(asset[1]).then(function (result) {
                checks.push({ id: asset[0], ok: result.ok, detail: String(result.status) });
              });
            });
          }, Promise.resolve());
        })
        .then(function () {
          return checks;
        });
    }

    function writeDiag(checks, extra) {
      if (!diagEl) return;
      var lines = ['স্ক্যানার ' + VERSION + ' · ' + new Date().toISOString().slice(11, 19) + ' UTC'];
      if (extra) lines.push(extra);
      (checks || []).forEach(function (check) {
        lines.push((check.ok ? '✓ ' : '✗ ') + check.id + ' ' + (check.detail || ''));
      });
      diagEl.textContent = lines.join('\n');
      diagEl.hidden = lines.length === 0;
    }

    function currentToken() {
      var session = win.authSession;
      return session && session.access_token ? session.access_token : '';
    }

    function readFiles(files) {
      var accepted = [];
      for (var i = 0; i < files.length && accepted.length < MAX_FILES; i += 1) {
        var problem = acceptFile(files[i]);
        if (problem) {
          say(errorText(problem), 'warn');
          continue;
        }
        accepted.push(files[i]);
      }
      return accepted;
    }

    function scan(files) {
      if (busy) return;
      var list = readFiles(files);
      if (!list.length) return;
      busy = true;
      if (reviewEl) reviewEl.hidden = true;
      if (applyBtn) applyBtn.disabled = true;
      if (pick) pick.disabled = true;
      setBar(2);
      say('OCR প্রস্তুতি যাচাই হচ্ছে…');

      var documents = [];
      var index = 0;
      var checks = [];
      var pageLog = [];

      function next() {
        if (index >= list.length) return Promise.resolve();
        var file = list[index];
        index += 1;
        var position = index;
        var name = file.name || 'document-' + position;

        if (isPdf(file)) {
          say('PDF পড়া হচ্ছে (' + position + '/' + list.length + ')');
          setBar(5 + ((position - 1) / list.length) * 85);
          return ensureEngine(function (message) {
            say(progressText(message, position, list.length));
          }).then(function (worker) {
            return readPdf(
              file,
              function (stage, fraction) {
                say(stage + ' (' + position + '/' + list.length + ')');
                setBar(5 + ((position - 1 + Math.min(0.99, fraction)) / list.length) * 85);
              },
              function (canvas) {
                return recognizeBest(worker, [canvas]).then(function (first) {
                  if (first.score >= 4) return { data: { text: first.text } };
                  return recognizeBest(worker, [binarize(canvas)]).then(function (second) {
                    var best = second.score > first.score ? second : first;
                    return { data: { text: best.text } };
                  });
                });
              }
            ).then(function (result) {
              var pages = result.pages || [];
              var text = result.text || '';
              var usedOcr = pages.filter(function (page) {
                return page.method === 'ocr';
              }).length;
              var failedPages = pages.filter(function (page) {
                return page.method === 'failed';
              }).length;
              pageLog.push(
                name + ': ' + pages.length + ' পৃষ্ঠা (' + (pages.length - usedOcr - failedPages) +
                  ' টেক্সট, ' + usedOcr + ' OCR' + (failedPages ? ', ' + failedPages + ' ব্যর্থ' : '') + ')'
              );
              documents.push({ filename: name, text: text, mimeType: 'application/pdf', pages: pages });
              return next();
            });
          });
        }

        say('ছবি প্রস্তুত হচ্ছে (' + position + '/' + list.length + ')');
        return preprocess(file)
          .then(function (canvas) {
            return ensureEngine(function (message) {
              say(progressText(message, position, list.length));
              var base = ((position - 1) + Math.min(1, message.progress || 0)) / list.length;
              setBar(5 + base * 85);
            }).then(function (worker) {
              // Plain enhanced page first; a binarised copy only when the first
              // pass recognised almost nothing — two passes on every page would
              // double the wait on a phone.
              return recognizeBest(worker, [canvas]).then(function (first) {
                if (first.score >= 4) return first;
                say('আবার চেষ্টা হচ্ছে — কনট্রাস্ট বাড়িয়ে (' + position + '/' + list.length + ')');
                return recognizeBest(worker, [binarize(canvas)]).then(function (second) {
                  if (second.score <= first.score) return first;
                  return second;
                });
              });
            });
          })
          .then(function (result) {
            var text = (result && result.text) || '';
            pageLog.push(
              name + ': ১ পৃষ্ঠা (OCR, কীওয়ার্ড ' + ((result && result.score) || 0) +
                ', ভ্যারিয়েন্ট ' + (((result && result.variants) || []).length) + ')'
            );
            documents.push({
              filename: name,
              text: text,
              mimeType: file.type || 'image/jpeg',
              pages: [{
                page: 1,
                method: 'ocr',
                chars: text.trim().length,
                score: (result && result.score) || 0
              }]
            });
            return next();
          });
      }

      preflight()
        .then(function (result) {
          checks = result;
          writeDiag(checks);
          var failed = checks.filter(function (check) {
            return !check.ok;
          });
          if (failed.length) {
            throw buildError('ocr_assets_missing', summarizeFailures(checks));
          }
          setBar(4);
          return next();
        })
        .then(function () {
          setBar(92);
          say('লেখা পড়া শেষ — তথ্য আলাদা করা হচ্ছে…');
          var token = currentToken();
          if (!token) throw buildError('unauthorized', 'Not signed in', 401);
          return win
            .fetch('/api/converter/text', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
              body: JSON.stringify({ documents: (lastScannedDocs = documents) })
            })
            .then(parseJsonResponse);
        })
        .then(function (payload) {
          draft = payload;
          setBar(100);
          renderReview(payload);
          renderDiagnostics(payload);
          // Auto-fill extracted fields directly into the profile form (no manual copy needed)
          if (payload && payload.draft && payload.draft.fields && Object.keys(payload.draft.fields).length > 0) {
            apply();
          }
          // If the server could not keep the audit rows, say so instead of
          // pretending the scan was stored.
          win.__ocrPageLog = pageLog.slice();
          var extra = pageLog.join(' · ');
          if (payload && payload.storageWarning) {
            extra = 'ডেটাবেসে সেভ হয়নি (' + payload.storageWarning + ') — রিভিউ ঠিকই কাজ করবে।' +
              (extra ? ' · ' + extra : '');
          }
          if (extra) writeDiag(checks, extra);
        })
        .catch(function (error) {
          console.error('[ocr]', error && error.code, error && error.message);
          if (reviewEl) reviewEl.hidden = true;
          setBar(0);
          var code = error && error.code;
          var fallback = code === 'request_failed' && error.status === 401
            ? ERROR_TEXT.unauthorized
            : 'কিছু একটা সমস্যা হয়েছে — আবার চেষ্টা করুন।';
          var message = code === 'ocr_assets_missing'
            ? 'স্ক্যান শুরু করা যাচ্ছে না — ' + error.message
            : errorText(code, fallback, error && error.message);
          if (code === 'request_failed' && error.status === 429) message = ERROR_TEXT.rate_limited;
          if (code === 'request_failed' && error.status === 403) message = ERROR_TEXT.csrf_origin;
          say(message, 'error');
          var diagLine = code === 'ocr_assets_missing'
            ? ''
            : 'কোড: ' + (code || 'unknown') +
              (error && error.status ? ' (HTTP ' + error.status + ')' : '') +
              (error && error.diagnostic ? ' · ' + error.diagnostic : '');
          writeDiag(checks, diagLine);
        })
        .then(function () {
          busy = false;
          if (pick) pick.disabled = false;
        });
    }

    /** A diagnostics row: label, value, and an optional status chip. */
    function row(label, value, state) {
      return (
        '<div class="ocr-diag-row"><span>' + escapeHtml(label) + '</span>' +
        '<b' + (state ? ' class="ocr-diag-' + escapeHtml(state) + '"' : '') + '>' +
        escapeHtml(String(value === 0 || value ? value : '—')) + '</b></div>'
      );
    }

    /**
     * Stage A–F. The customer only ever sees counts and masked values here; the
     * downloaded JSON has the same masking, so a screenshot or a file can be
     * shared without leaking an NID.
     */
    function renderDiagnostics(payload) {
      if (!diagBox || !diagStages) return;
      var diag = (payload && payload.diagnostics) || null;
      lastDiagnostics = diag;
      if (!diag) {
        diagBox.hidden = true;
        return;
      }

      var html = [];
      var counts = diag.counts || {};

      // A + B: the files and their pages.
      html.push('<h4>স্টেজ A–B · ফাইল ও পৃষ্ঠা</h4>');
      (diag.files || []).forEach(function (file) {
        html.push('<p class="ocr-diag-file"><b>' + escapeHtml(file.filename) + '</b> · ' +
          escapeHtml(file.mimeType || '') + ' · ' + escapeHtml(file.documentType || 'other') +
          ' · ' + escapeHtml(file.pages) + ' পৃষ্ঠা</p>');
        (file.pageDetails || []).forEach(function (page) {
          html.push(row(
            'পৃষ্ঠা ' + page.page + ' · ' + page.method,
            page.chars + ' অক্ষর' + (page.ok ? '' : ' · ব্যর্থ'),
            page.ok ? 'ok' : 'bad'
          ));
        });
      });

      // C: the raw recognised text per page (digits masked).
      html.push('<h4>স্টেজ C · প্রতি পৃষ্ঠার আসল টেক্সট</h4>');
      (diag.files || []).forEach(function (file) {
        (file.pageDetails || []).forEach(function (page) {
          if (!page.text) return;
          html.push('<pre class="ocr-diag-text">' + escapeHtml('পৃষ্ঠা ' + page.page + ':\n' + page.text) + '</pre>');
        });
      });

      // D: what the parser found, with the number of misses.
      html.push('<h4>স্টেজ D · পার্সার</h4>');
      html.push(row('শনাক্ত হয়েছে', counts.found || 0, 'ok'));
      html.push(row('যাচাই দরকার', counts.review || 0, 'warn'));
      html.push(row('সাংঘর্ষিক', counts.conflict || 0, 'bad'));
      html.push(row('অনুপস্থিত কলাম', counts.missing || 0));
      Object.keys(diag.fields || {}).forEach(function (key) {
        var field = diag.fields[key] || {};
        html.push(row(key + ' · ' + (field.status || ''), field.value, field.status === 'found' ? 'ok' : 'warn'));
      });

      // E: field → form input → database column.
      html.push('<h4>স্টেজ E · ফর্ম ও ডেটাবেস ম্যাপিং</h4>');
      var mapping = diag.mapping || [];
      var noColumn = mapping.filter(function (item) {
        return item.status !== 'mapped';
      });
      html.push(row('ম্যাপ হয়েছে', mapping.length - noColumn.length, 'ok'));
      html.push(row('কলাম নেই', noColumn.length, noColumn.length ? 'bad' : 'ok'));
      mapping.forEach(function (item) {
        html.push(row(item.key + ' → ' + (item.column || '—'), item.status, item.status === 'mapped' ? 'ok' : 'bad'));
      });

      // F: the real form write, once the customer presses apply.
      html.push('<h4>স্টেজ F · ফর্মে বসানো</h4>');
      if (lastMapping) {
        html.push(row('ঘরে বসেছে', lastMapping.filled.length, 'ok'));
        html.push(row('আগের মান রাখা হয়েছে', lastMapping.kept.length, 'warn'));
        html.push(row('কোনো ঘর নেই', lastMapping.unknown.length, lastMapping.unknown.length ? 'bad' : 'ok'));
        if (lastMapping.unknown.length) {
          html.push(row('ঘর ছাড়া ফিল্ড', lastMapping.unknown.join(', '), 'bad'));
        }
      } else {
        html.push(row('অবস্থা', 'বাছাই করার পর দেখাবে'));
      }

      diagStages.innerHTML = html.join('');
      diagBox.hidden = false;
    }

    function downloadDiagnostics() {
      if (!lastDiagnostics) return;
      var payload = {
        scanner: VERSION,
        generatedAt: new Date().toISOString(),
        pageLog: pageLogSafe(),
        diagnostics: lastDiagnostics,
        formMapping: lastMapping
      };
      var blob = new win.Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      var url = win.URL.createObjectURL(blob);
      var link = doc.createElement('a');
      link.href = url;
      link.download = 'ocr-diagnostics-' + Date.now() + '.json';
      doc.body.appendChild(link);
      link.click();
      doc.body.removeChild(link);
      win.setTimeout(function () {
        win.URL.revokeObjectURL(url);
      }, 2000);
    }

    function pageLogSafe() {
      return (win.__ocrPageLog || []).slice(0, 40);
    }

    function renderReview(payload) {
      if (!reviewEl) return;
      var fields = (payload && payload.draft && payload.draft.fields) || {};
      var conflicts = (payload && payload.draft && payload.draft.conflicts) || {};
      var groups = (payload && payload.review) || [];
      var keys = Object.keys(fields);
      var html = [];

      if (!keys.length) {
        reviewEl.innerHTML =
          '<p class="ocr-empty">কোনো তথ্য পাওয়া যায়নি। ছবিটি ভালো আলোয়, সোজা করে, পুরো কার্ডসহ আবার তুলুন।</p>';
        reviewEl.hidden = false;
        return;
      }

      var fullTextParts = (lastScannedDocs || []).map(function (d, idx) {
        var hdr = 'DOCUMENT ' + (idx + 1) + (d.filename ? ' — ' + d.filename : '');
        return hdr + '\n' + String(d.text || '').trim();
      }).filter(Boolean);
      var fullExtractedText = fullTextParts.join('\n\n');
      if (fullExtractedText) {
        html.push(
          '<div class="ocr-group" style="background:#f8fbf9;border:1px solid #cfe0d6;border-radius:10px;padding:12px;margin-bottom:14px;">' +
            '<h4 style="margin:0 0 6px;">১. স্ক্যান থেকে প্রাপ্ত সম্পূর্ণ টেক্সট (' + fullExtractedText.length + ' অক্ষর)</h4>' +
            '<textarea readonly rows="7" style="width:100%;font-family:monospace;font-size:12px;line-height:1.5;padding:8px;border:1px solid #d5e2db;border-radius:8px;background:#fff;resize:vertical;">' +
              escapeHtml(fullExtractedText) +
            '</textarea>' +
          '</div>'
        );
      }
      html.push('<p class="ocr-review-lead">২. ডকুমেন্ট থেকে শনাক্ত করা তথ্য — ভুল থাকলে এখানেই ঠিক করুন, তারপর <b>“বাছাই করা তথ্য ফর্মে বসান”</b> বাটনে ক্লিক করুন:</p>');
      groups.forEach(function (group) {
        var rows = (group.fields || []).filter(function (field) {
          return field.status !== 'missing';
        });
        if (!rows.length) return;
        html.push('<div class="ocr-group"><h4>' + escapeHtml(group.titleBn) + '</h4>');
        rows.forEach(function (field) {
          var badge = statusBadge(field.status);
          var conflictsForKey = conflicts[field.key] || [];
          var checked = field.status !== 'conflict' ? ' checked' : '';
          html.push('<label class="ocr-row" data-key="' + escapeHtml(field.key) + '">');
          html.push('<input type="checkbox" data-ocr-field="' + escapeHtml(field.key) + '"' + checked + '>');
          html.push('<span class="ocr-row-body">');
          html.push(
            '<span class="ocr-row-head"><b>' +
              escapeHtml(field.labelBn) +
              '</b><i class="ocr-badge ocr-badge-' +
              badge.key +
              '">' +
              escapeHtml(badge.text) +
              '</i></span>'
          );
          html.push('<input class="ocr-value" data-ocr-input="' + escapeHtml(field.key) + '" value="' + escapeHtml(field.suggested) + '">');
          if (conflictsForKey.length > 1) {
            html.push(
              '<span class="ocr-alt">' +
                conflictsForKey
                  .map(function (item) {
                    return escapeHtml(item.source || '?') + ': ' + escapeHtml(item.value);
                  })
                  .join('<br>') +
                '</span>'
            );
          } else if (field.differs) {
            html.push('<span class="ocr-alt">আপনার প্রোফাইলে এখন: ' + escapeHtml(field.currentValue) + '</span>');
          }
          html.push('</span></label>');
        });
        html.push('</div>');
      });

      // Several jobs in one CV: the form has a single block, so show every
      // entry here and keep the whole list for the save.
      var jobs = (payload && payload.draft && payload.draft.experiences) || [];
      if (jobs.length) {
        html.push('<div class="ocr-group ocr-jobs"><h4>কর্ম অভিজ্ঞতা (' + jobs.length + 'টি)</h4>');
        jobs.forEach(function (job) {
          var when = [job.from, job.current ? 'চলমান' : job.to].filter(Boolean).join(' → ');
          html.push(
            '<div class="ocr-job"><b>' + escapeHtml(job.designation || 'পদবী নেই') + '</b>' +
              ' — ' + escapeHtml(job.organization) +
              (when ? '<span class="ocr-alt">' + escapeHtml(when) + '</span>' : '') +
              (job.address ? '<span class="ocr-alt">' + escapeHtml(job.address) + '</span>' : '') +
            '</div>'
          );
        });
        html.push('<p class="ocr-privacy">সেভ করলে এই অভিজ্ঞতাগুলো আপনার প্রোফাইলের অভিজ্ঞতা তালিকায় যোগ হবে।</p>');
        html.push('</div>');
      }

      var warnings = (payload && payload.files ? payload.files : []).reduce(function (all, file) {
        return all.concat((file.warnings || []).map(function (warning) {
          return (file.filename ? file.filename + ': ' : '') + warning;
        }));
      }, []);
      if (warnings.length) {
        html.push('<div class="ocr-warn">' + warnings.map(escapeHtml).join('<br>') + '</div>');
      }
      html.push('<p class="ocr-privacy">ছবিগুলো কোথাও আপলোড হয়নি — শুধু লেখাটুকু সার্ভারে গেছে।</p>');

      reviewEl.innerHTML = html.join('');
      reviewEl.hidden = false;
      if (applyBtn) {
        applyBtn.disabled = false;
        applyBtn.textContent = '✅ বাছাই করা তথ্য ফর্মে বসান';
      }
    }

    function collectChoices() {
      var out = {};
      if (!reviewEl) return out;
      var boxes = reviewEl.querySelectorAll('[data-ocr-field]');
      for (var i = 0; i < boxes.length; i += 1) {
        var box = boxes[i];
        if (!box.checked) continue;
        var key = box.getAttribute('data-ocr-field');
        var valueInput = reviewEl.querySelector('[data-ocr-input="' + key + '"]');
        var value = valueInput ? String(valueInput.value || '').trim() : '';
        if (value) out[key] = { value: value, status: 'found', confidence: 0.9, source: 'ocr' };
      }
      return out;
    }

    function apply() {
      if (!form) return;
      var picked = collectChoices();
      var result = fillForm(form, picked);
      lastMapping = result;

      // Filling experience / masters fields without ticking their switch would
      // hide them again on the next render, so tick the box too.
      var filledKeys = result.filled || [];
      if (filledKeys.some(function (key) { return key.indexOf('exp') === 0; }) && form.elements.expApplicable) {
        form.elements.expApplicable.checked = true;
      }
      if (filledKeys.some(function (key) { return key.indexOf('masters') === 0; }) && form.elements.mastersApplicable) {
        form.elements.mastersApplicable.checked = true;
      }

      // The job list is not a set of inputs; it rides along in a hidden field
      // so `PUT /api/profile` can write profile_work_experiences rows.
      var jobs = (draft && draft.draft && draft.draft.experiences) || (draft && draft.experiences) || [];
      var carrier = form.elements ? form.elements.experiences : null;
      if (carrier) {
        // A scan without jobs must not leave an older list behind.
        carrier.value = jobs.length ? JSON.stringify(jobs) : '';
        if (jobs.length) result.filled.push('experiences');
      }
      // Keep the full extracted text visible right above the profile form
      var formTextBox = doc.getElementById('ocrExtractedTextOnForm');
      var formTextPre = doc.getElementById('ocrExtractedTextBody');
      var formMissingEl = doc.getElementById('ocrMissingFieldsHint');
      var fullParts = (lastScannedDocs || []).map(function (d, idx) {
        return 'DOCUMENT ' + (idx + 1) + (d.filename ? ' — ' + d.filename : '') + '\n' + String(d.text || '').trim();
      }).filter(Boolean);
      if (formTextBox && formTextPre && fullParts.length) {
        formTextPre.value = fullParts.join('\n\n');
        formTextBox.hidden = false;
      }

      // Compute which important profile fields are still blank so the customer knows what to fill
      var importantFields = [
        ['name', 'নাম (English)'],
        ['fatherName', 'পিতার নাম'],
        ['motherName', 'মাতার নাম'],
        ['dob', 'জন্ম তারিখ'],
        ['nid', 'NID নম্বর'],
        ['phone', 'মোবাইল নম্বর'],
        ['district', 'বর্তমান জেলা'],
        ['presentVillage', 'বর্তমান ঠিকানা'],
        ['sscBoard', 'SSC বোর্ড'],
        ['sscResultOnly', 'SSC ফলাফল'],
        ['sscYear', 'SSC পাসের সন'],
        ['hscBoard', 'HSC বোর্ড'],
        ['hscResultOnly', 'HSC ফলাফল'],
        ['hscYear', 'HSC পাসের সন']
      ];
      var missingNames = [];
      importantFields.forEach(function (pair) {
        var el = form.elements ? form.elements[pair[0]] : null;
        if (el && !String(el.value || '').trim()) {
          missingNames.push(pair[1]);
        }
      });
      if (formMissingEl) {
        if (missingNames.length) {
          formMissingEl.hidden = false;
          formMissingEl.innerHTML = '<b>এখনো ফাঁকা আছে (' + missingNames.length + 'টি):</b> ' +
            missingNames.map(escapeHtml).join(' • ') +
            ' — এগুলো পূরণ করে নিচে <b>“প্রোফাইল সেভ করুন”</b> বাটনে ক্লিক করুন।';
        } else {
          formMissingEl.hidden = true;
        }
      }

      form.dispatchEvent(new win.Event('change', { bubbles: true }));
      form.dispatchEvent(new win.Event('input', { bubbles: true }));

      // ALWAYS switch the customer straight to the Profile Form tab
      if (typeof win.switchDashboardTab === 'function') {
        win.switchDashboardTab('my_profile');
      } else {
        var profTab = doc.querySelector('[data-dash-tab="my_profile"]');
        if (profTab && typeof profTab.click === 'function') profTab.click();
      }

      var first = result.filled.length && form.elements ? form.elements[result.filled[0]] : null;
      var target = (formTextBox && !formTextBox.hidden) ? formTextBox : (first || form);
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      if (first && typeof first.focus === 'function') {
        try {
          first.focus({ preventScroll: true });
        } catch (_) {
          first.focus();
        }
      }

      say(
        result.filled.length
          ? result.filled.length + ' টি ঘর ফর্মে বসানো হয়েছে' + (result.kept.length ? ' — ' + result.kept.length + ' ঘরে আপনার আগের তথ্য রাখা হয়েছে' : '') + '। বাকি তথ্য পূরণ করে নিচে সেভ করুন।'
          : 'ফর্মটি খোলা হয়েছে — প্রাপ্ত টেক্সট দেখে তথ্যগুলো মিলিয়ে নিয়ে সেভ করুন।',
        'ok'
      );
      if (hintEl) hintEl.hidden = false;
      if (reviewEl) reviewEl.hidden = true;
    }

    function reset() {
      draft = null;
      lastDiagnostics = null;
      lastMapping = null;
      if (diagBox) diagBox.hidden = true;
      if (diagStages) diagStages.innerHTML = '';
      if (reviewEl) reviewEl.hidden = true;
      if (hintEl) hintEl.hidden = true;
      if (applyBtn) applyBtn.disabled = true;
      if (input) input.value = '';
      setBar(0);
      say('');
    }

    function escapeHtml(value) {
      return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    if (pick && input) {
      pick.addEventListener('click', function () {
        if (!busy) input.click();
      });
    }
    if (input) {
      input.addEventListener('change', function () {
        var files = input.files ? Array.prototype.slice.call(input.files) : [];
        if (files.length) scan(files);
      });
    }
    if (applyBtn) applyBtn.addEventListener('click', apply);
    if (diagDownload) diagDownload.addEventListener('click', downloadDiagnostics);
    if (resetBtn) resetBtn.addEventListener('click', reset);

    return { scan: scan, apply: apply, reset: reset, getDraft: function () { return draft; } };
  }

  function autoMount() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    var start = function () {
      try {
        mount(window, document);
      } catch (error) {
        console.error('[ocr] mount failed', error);
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }

  autoMount();

  return {
    BASE: BASE,
    LANGS: LANGS,
    MAX_FILES: MAX_FILES,
    MAX_BYTES: MAX_BYTES,
    MAX_SIDE: MAX_SIDE,
    VERSION: VERSION,
    absoluteBase: absoluteBase,
    summarizeFailures: summarizeFailures,
    corePathFor: corePathFor,
    workerOptions: workerOptions,
    progressText: progressText,
    statusBadge: statusBadge,
    acceptFile: acceptFile,
    dateValue: dateValue,
    fillForm: fillForm,
    errorText: errorText,
    simdSupported: simdSupported,
    mount: mount
  };
});
