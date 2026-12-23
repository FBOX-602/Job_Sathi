"""Offline text extraction: digital PDF text first, local Tesseract OCR second.

Runs entirely on the host — no outbound network calls at all. Heavy imports
(PyMuPDF, OpenCV, pytesseract) are lazy so `GET /health` still answers on a
machine where Tesseract has not been installed yet.
"""

from __future__ import annotations

import hashlib
import io
import os
import time
from collections import OrderedDict
from typing import Dict, Optional

from .security import MAX_PAGES, Upload

TESSERACT_LANG = os.environ.get("CONVERTER_TESSERACT_LANG", "ben+eng")
TESSERACT_CMD = os.environ.get("TESSERACT_CMD") or None
OCR_DPI = int(os.environ.get("CONVERTER_OCR_DPI", "300"))
MIN_DIGITAL_CHARS = 40          # below this a PDF page is treated as scanned
CACHE_LIMIT = 32                # in-memory LRU of OCR results
PDF_MAX_PAGES = int(os.environ.get("CONVERTER_MAX_PDF_PAGES", str(MAX_PAGES)))


class OcrUnavailable(RuntimeError):
    """Tesseract or a Python dependency is missing on this host."""


_cache: "OrderedDict[str, Dict[str, object]]" = OrderedDict()


def _cached(key: str) -> Optional[Dict[str, object]]:
    if key in _cache:
        _cache.move_to_end(key)
        return _cache[key]
    return None


def _remember(key: str, value: Dict[str, object]) -> None:
    _cache[key] = value
    _cache.move_to_end(key)
    while len(_cache) > CACHE_LIMIT:
        _cache.popitem(last=False)


def checksum(blob: bytes) -> str:
    return hashlib.sha256(blob).hexdigest()


def availability() -> Dict[str, object]:
    """What can this host actually do? Used by /health and by Express boot logs."""
    info: Dict[str, object] = {"pdf": False, "opencv": False, "tesseract": False, "languages": [], "version": None}
    try:
        import fitz  # noqa: F401

        info["pdf"] = True
    except Exception:  # pragma: no cover - depends on host
        pass
    try:
        import cv2  # noqa: F401

        info["opencv"] = True
    except Exception:  # pragma: no cover
        pass
    try:
        import pytesseract

        if TESSERACT_CMD:
            pytesseract.pytesseract.tesseract_cmd = TESSERACT_CMD
        info["version"] = str(pytesseract.get_tesseract_version())
        info["languages"] = sorted(pytesseract.get_languages(config=""))
        info["tesseract"] = True
    except Exception:  # pragma: no cover - the normal case in CI
        pass
    return info


def _ocr_image(image) -> str:
    import numpy as np
    import pytesseract

    if TESSERACT_CMD:
        pytesseract.pytesseract.tesseract_cmd = TESSERACT_CMD

    array = np.array(image.convert("L") if hasattr(image, "convert") else image)
    try:
        import cv2

        array = cv2.fastNlMeansDenoising(array, None, 10, 7, 21)
        clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
        array = clahe.apply(array)
        # Deskew: rotate so the dominant text baseline is horizontal.
        _, thresh = cv2.threshold(array, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)
        coords = cv2.findNonZero(thresh)
        if coords is not None:
            angle = cv2.minAreaRect(coords)[-1]
            angle = -(90 + angle) if angle < -45 else -angle
            if 0.5 < abs(angle) < 15:
                (h, w) = array.shape[:2]
                matrix = cv2.getRotationMatrix2D((w // 2, h // 2), angle, 1.0)
                array = cv2.warpAffine(array, matrix, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    except Exception:  # pragma: no cover - OpenCV is optional
        pass

    return pytesseract.image_to_string(array, lang=TESSERACT_LANG, config="--oem 1 --psm 6")


def _extract_pdf(blob: bytes) -> Dict[str, object]:
    try:
        import fitz  # PyMuPDF
    except Exception as exc:  # pragma: no cover
        raise OcrUnavailable("PyMuPDF ইনস্টল করা নেই — সার্ভারে pymupdf যোগ করুন।") from exc

    document = fitz.open(stream=blob, filetype="pdf")
    try:
        if document.page_count == 0:
            raise OcrUnavailable("PDF-এ কোনো পৃষ্ঠা নেই।")
        if document.page_count > PDF_MAX_PAGES:
            raise OcrUnavailable(f"PDF-এ {PDF_MAX_PAGES}টির বেশি পৃষ্ঠা আছে — প্রথম {PDF_MAX_PAGES}টি নিন।")

        chunks = []
        ocr_pages = 0
        digital_pages = 0
        for page_number in range(document.page_count):
            page = document.load_page(page_number)
            text = (page.get_text("text", sort=True) or "").strip()
            if len(text) >= MIN_DIGITAL_CHARS:
                digital_pages += 1
                chunks.append(text)
                continue
            # Scanned (or near-empty) page → render and OCR it.
            pixmap = page.get_pixmap(dpi=OCR_DPI)
            from PIL import Image

            image = Image.open(io.BytesIO(pixmap.tobytes("png")))
            chunks.append(_ocr_image(image))
            ocr_pages += 1

        engine = "digital" if ocr_pages == 0 else ("ocr" if digital_pages == 0 else "mixed")
        return {
            "text": "\n\n".join(chunks).strip(),
            "engine": engine,
            "pages": document.page_count,
            "ocrPages": ocr_pages,
        }
    finally:
        document.close()


def _extract_image(upload: Upload) -> Dict[str, object]:
    try:
        from PIL import Image, ImageOps
    except Exception as exc:  # pragma: no cover
        raise OcrUnavailable("Pillow ইনস্টল করা নেই — সার্ভারে pillow যোগ করুন।") from exc

    image = Image.open(io.BytesIO(upload.blob))
    image = ImageOps.exif_transpose(image)  # honour the camera rotation flag
    text = _ocr_image(image)
    return {"text": text.strip(), "engine": "ocr", "pages": 1, "ocrPages": 1}


def extract_text(upload: Upload) -> Dict[str, object]:
    """Extract text from one upload. Results are cached by content hash."""
    key = f"{checksum(upload.blob)}:{TESSERACT_LANG}:{OCR_DPI}"
    cached = _cached(key)
    if cached:
        return {**cached, "cached": True}

    started = time.time()
    try:
        result = _extract_pdf(upload.blob) if upload.kind == "pdf" else _extract_image(upload)
    except OcrUnavailable:
        raise
    except Exception as exc:  # corrupted file, unsupported encoding, …
        raise OcrUnavailable(f"ডকুমেন্ট পড়া যায়নি: {exc}") from exc

    result["durationMs"] = int((time.time() - started) * 1000)
    result["checksum"] = key.split(":")[0]
    result["cached"] = False
    _remember(key, result)
    return result
