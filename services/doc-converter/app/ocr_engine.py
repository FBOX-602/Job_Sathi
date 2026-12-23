from __future__ import annotations

import io
import os
from collections import OrderedDict
from dataclasses import dataclass
from typing import List

import cv2
import fitz  # PyMuPDF
import numpy as np
import pytesseract
from fastapi import HTTPException
from PIL import Image, ImageOps

from .config import (
    CACHE_MAX_ENTRIES,
    MAX_PDF_PAGES,
    OCR_DPI,
    OCR_LANGUAGES,
    TESSDATA_PREFIX,
    TESSERACT_CMD,
)

pytesseract.pytesseract.tesseract_cmd = TESSERACT_CMD
if TESSDATA_PREFIX:
    os.environ["TESSDATA_PREFIX"] = TESSDATA_PREFIX


@dataclass
class OcrResult:
    text: str
    method: str  # digital_pdf | scanned_pdf_ocr | mixed_pdf | image_ocr
    page_count: int
    ocr_pages: int
    cached: bool = False


_OCR_CACHE: "OrderedDict[str, OcrResult]" = OrderedDict()


def _cache_get(checksum: str) -> OcrResult | None:
    hit = _OCR_CACHE.get(checksum)
    if hit is None:
        return None
    _OCR_CACHE.move_to_end(checksum)
    return OcrResult(
        text=hit.text,
        method=hit.method,
        page_count=hit.page_count,
        ocr_pages=hit.ocr_pages,
        cached=True,
    )


def _cache_put(checksum: str, result: OcrResult) -> None:
    _OCR_CACHE[checksum] = result
    _OCR_CACHE.move_to_end(checksum)
    while len(_OCR_CACHE) > CACHE_MAX_ENTRIES:
        _OCR_CACHE.popitem(last=False)


def _deskew_image(gray: np.ndarray) -> np.ndarray:
    """Correct minor document rotation (-15..+15 deg) without distorting upright scans."""
    try:
        inv = cv2.bitwise_not(gray)
        thresh = cv2.threshold(inv, 0, 255, cv2.THRESH_BINARY | cv2.THRESH_OTSU)[1]
        coords = np.column_stack(np.where(thresh > 0))
        if len(coords) < 200:
            return gray
        angle = cv2.minAreaRect(coords)[-1]
        if angle < -45:
            angle = -(90 + angle)
        else:
            angle = -angle
        if abs(angle) < 0.6 or abs(angle) > 15.0:
            return gray
        h, w = gray.shape[:2]
        center = (w // 2, h // 2)
        matrix = cv2.getRotationMatrix2D(center, angle, 1.0)
        return cv2.warpAffine(gray, matrix, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    except Exception:
        return gray


def preprocess_for_ocr(img_bgr: np.ndarray) -> np.ndarray:
    """Grayscale -> upscale small images -> denoise -> contrast (CLAHE) -> deskew."""
    h, w = img_bgr.shape[:2]
    if max(h, w) < 1200:
        scale = 2.0
        img_bgr = cv2.resize(img_bgr, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)

    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
    denoised = cv2.medianBlur(gray, 3)
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    enhanced = clahe.apply(denoised)
    deskewed = _deskew_image(enhanced)
    return deskewed


def run_tesseract_on_image(img_bgr: np.ndarray) -> str:
    processed = preprocess_for_ocr(img_bgr)
    pil_img = Image.fromarray(processed)
    config = "--oem 3 --psm 6"
    try:
        return pytesseract.image_to_string(pil_img, lang=OCR_LANGUAGES, config=config)
    except pytesseract.TesseractNotFoundError as exc:
        raise HTTPException(
            status_code=503,
            detail="Local Tesseract OCR engine is not installed on this server.",
        ) from exc
    except pytesseract.TesseractError as exc:
        # Fall back to English if Bengali traineddata is missing on host
        if "ben" in OCR_LANGUAGES and "ben" in str(exc).lower():
            return pytesseract.image_to_string(pil_img, lang="eng", config=config)
        raise HTTPException(status_code=500, detail=f"OCR processing failed: {exc}") from exc


def extract_text_from_image_bytes(data: bytes, checksum: str) -> OcrResult:
    cached = _cache_get(checksum)
    if cached:
        return cached

    try:
        pil = Image.open(io.BytesIO(data))
        pil = ImageOps.exif_transpose(pil).convert("RGB")
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Corrupted or unreadable image file.") from exc

    arr = np.array(pil)
    bgr = cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)
    text = run_tesseract_on_image(bgr).strip()

    result = OcrResult(text=text, method="image_ocr", page_count=1, ocr_pages=1, cached=False)
    _cache_put(checksum, result)
    return result


def extract_text_from_pdf_bytes(data: bytes, checksum: str) -> OcrResult:
    cached = _cache_get(checksum)
    if cached:
        return cached

    try:
        doc = fitz.open(stream=data, filetype="pdf")
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Corrupted or invalid PDF file.") from exc

    try:
        if doc.is_encrypted:
            raise HTTPException(status_code=400, detail="Password-protected PDF files are not supported.")

        page_count = len(doc)
        if page_count == 0:
            raise HTTPException(status_code=400, detail="PDF contains no pages.")
        if page_count > MAX_PDF_PAGES:
            raise HTTPException(
                status_code=400,
                detail=f"PDF exceeds maximum allowed page count ({MAX_PDF_PAGES} pages).",
            )

        page_texts: List[str] = []
        ocr_pages = 0
        digital_pages = 0
        zoom = OCR_DPI / 72.0
        matrix = fitz.Matrix(zoom, zoom)

        for page in doc:
            digital_text = (page.get_text("text", sort=True) or "").strip()
            meaningful_chars = len("".join(digital_text.split()))
            if meaningful_chars >= 40:
                page_texts.append(digital_text)
                digital_pages += 1
            else:
                pix = page.get_pixmap(matrix=matrix, alpha=False)
                img = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
                bgr = cv2.cvtColor(img, cv2.COLOR_RGB2BGR) if pix.n >= 3 else cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
                ocr_text = run_tesseract_on_image(bgr).strip()
                page_texts.append(ocr_text or digital_text)
                ocr_pages += 1

        if ocr_pages == 0:
            method = "digital_pdf"
        elif digital_pages == 0:
            method = "scanned_pdf_ocr"
        else:
            method = "mixed_pdf"

        combined = "\n\n".join(t for t in page_texts if t).strip()
        result = OcrResult(
            text=combined,
            method=method,
            page_count=page_count,
            ocr_pages=ocr_pages,
            cached=False,
        )
        _cache_put(checksum, result)
        return result
    finally:
        doc.close()


def extract_document_text(ext: str, data: bytes, checksum: str) -> OcrResult:
    if ext == ".pdf":
        return extract_text_from_pdf_bytes(data, checksum)
    return extract_text_from_image_bytes(data, checksum)
