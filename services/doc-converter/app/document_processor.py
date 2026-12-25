from __future__ import annotations

import io
import os
import re
import tempfile
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path
from typing import List

import fitz  # PyMuPDF
import pytesseract
from fastapi import HTTPException
from markitdown import MarkItDown
from PIL import Image, ImageFilter, ImageOps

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

_MARKITDOWN = MarkItDown(enable_plugins=False)


@dataclass
class PageText:
    page_number: int
    method: str  # digital_pdf | markitdown_docx | scanned_pdf_ocr | image_ocr
    raw_text: str
    normalized_text: str


@dataclass
class ProcessedDocument:
    file_name: str
    checksum: str
    method: str
    page_count: int
    ocr_pages: int
    pages: List[PageText] = field(default_factory=list)
    raw_text: str = ""
    unified_text: str = ""
    cached: bool = False


_CACHE: "OrderedDict[str, ProcessedDocument]" = OrderedDict()


def _cache_get(checksum: str, file_name: str, doc_index: int) -> ProcessedDocument | None:
    hit = _CACHE.get(checksum)
    if hit is None:
        return None
    _CACHE.move_to_end(checksum)
    return ProcessedDocument(
        file_name=file_name,
        checksum=hit.checksum,
        method=hit.method,
        page_count=hit.page_count,
        ocr_pages=hit.ocr_pages,
        pages=hit.pages,
        raw_text=hit.raw_text,
        unified_text=build_unified_document_text(doc_index, hit.pages),
        cached=True,
    )


def _cache_put(checksum: str, doc: ProcessedDocument) -> None:
    _CACHE[checksum] = doc
    _CACHE.move_to_end(checksum)
    while len(_CACHE) > CACHE_MAX_ENTRIES:
        _CACHE.popitem(last=False)


def normalize_page_text(raw: str) -> str:
    """Clean control characters and collapse excessive whitespace while preserving line order."""
    if not raw:
        return ""
    text = raw.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", text)
    lines = []
    for line in text.split("\n"):
        cleaned = re.sub(r"[ \t\u00a0]+", " ", line).strip()
        lines.append(cleaned)
    normalized = "\n".join(lines)
    normalized = re.sub(r"\n{3,}", "\n\n", normalized)
    return normalized.strip()


def build_unified_document_text(doc_index: int, pages: List[PageText]) -> str:
    """Format pages in the mandatory unified representation: DOCUMENT N — PAGE M."""
    blocks = []
    for page in pages:
        header = f"DOCUMENT {doc_index} — PAGE {page.page_number}"
        body = page.normalized_text or page.raw_text or "(No text detected on this page)"
        blocks.append(f"{header}\n\n{body}")
    return "\n\n".join(blocks).strip()


def preprocess_pil_for_ocr(pil_img: Image.Image) -> Image.Image:
    """Use Pillow only (no heavy CV dependency) to prepare scans for Tesseract ben+eng OCR."""
    img = ImageOps.exif_transpose(pil_img).convert("RGB")
    w, h = img.size
    if max(w, h) < 1400:
        scale = min(2.5, 1600.0 / max(1, max(w, h)))
        img = img.resize((int(w * scale), int(h * scale)), Image.Resampling.LANCZOS)
    gray = ImageOps.grayscale(img)
    gray = ImageOps.autocontrast(gray, cutoff=1)
    gray = gray.filter(ImageFilter.SHARPEN)
    return gray


def run_tesseract(pil_img: Image.Image) -> str:
    processed = preprocess_pil_for_ocr(pil_img)
    config = "--oem 3 --psm 6"
    try:
        return pytesseract.image_to_string(processed, lang=OCR_LANGUAGES, config=config)
    except pytesseract.TesseractNotFoundError as exc:
        raise HTTPException(
            status_code=503,
            detail="Local Tesseract OCR engine is not installed on this server.",
        ) from exc
    except pytesseract.TesseractError as exc:
        # Fallback to English only if Bengali traineddata is unavailable on the host
        if "ben" in OCR_LANGUAGES and "ben" in str(exc).lower():
            return pytesseract.image_to_string(processed, lang="eng", config=config)
        raise HTTPException(status_code=500, detail=f"OCR processing failed: {exc}") from exc


def _convert_with_markitdown(data: bytes, suffix: str) -> str:
    """Convert supported digital documents via Microsoft MarkItDown using a secure temp dir."""
    with tempfile.TemporaryDirectory(prefix="eapplybd_doc_") as tmpdir:
        tmp_path = Path(tmpdir) / f"upload{suffix}"
        tmp_path.write_bytes(data)
        try:
            result = _MARKITDOWN.convert(str(tmp_path))
            return (result.text_content or "").strip()
        except Exception:
            return ""


def process_image_bytes(file_name: str, data: bytes, checksum: str, doc_index: int) -> ProcessedDocument:
    cached = _cache_get(checksum, file_name, doc_index)
    if cached:
        return cached

    try:
        pil = Image.open(io.BytesIO(data))
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Corrupted or unreadable image file.") from exc

    raw = run_tesseract(pil).strip()
    norm = normalize_page_text(raw)
    pages = [PageText(page_number=1, method="image_ocr", raw_text=raw, normalized_text=norm)]

    doc = ProcessedDocument(
        file_name=file_name,
        checksum=checksum,
        method="image_ocr",
        page_count=1,
        ocr_pages=1,
        pages=pages,
        raw_text=raw,
        unified_text=build_unified_document_text(doc_index, pages),
    )
    _cache_put(checksum, doc)
    return doc


def process_docx_bytes(file_name: str, data: bytes, checksum: str, doc_index: int) -> ProcessedDocument:
    cached = _cache_get(checksum, file_name, doc_index)
    if cached:
        return cached

    raw = _convert_with_markitdown(data, ".docx")
    if not raw:
        raise HTTPException(status_code=400, detail="Could not extract text from the uploaded DOCX file.")

    # Split on explicit form-feed page breaks if present, otherwise treat as page 1
    chunks = [c for c in raw.split("\f") if c.strip()] or [raw]
    pages = [
        PageText(
            page_number=idx,
            method="markitdown_docx",
            raw_text=chunk.strip(),
            normalized_text=normalize_page_text(chunk),
        )
        for idx, chunk in enumerate(chunks, start=1)
    ]

    doc = ProcessedDocument(
        file_name=file_name,
        checksum=checksum,
        method="markitdown_docx",
        page_count=len(pages),
        ocr_pages=0,
        pages=pages,
        raw_text=raw,
        unified_text=build_unified_document_text(doc_index, pages),
    )
    _cache_put(checksum, doc)
    return doc


def process_pdf_bytes(file_name: str, data: bytes, checksum: str, doc_index: int) -> ProcessedDocument:
    cached = _cache_get(checksum, file_name, doc_index)
    if cached:
        return cached

    try:
        pdf = fitz.open(stream=data, filetype="pdf")
    except Exception as exc:
        raise HTTPException(status_code=400, detail="Corrupted or invalid PDF file.") from exc

    try:
        if pdf.is_encrypted:
            raise HTTPException(status_code=400, detail="Password-protected PDF files are not supported.")

        page_count = len(pdf)
        if page_count == 0:
            raise HTTPException(status_code=400, detail="PDF contains no pages.")
        if page_count > MAX_PDF_PAGES:
            raise HTTPException(
                status_code=400,
                detail=f"PDF exceeds maximum allowed page count ({MAX_PDF_PAGES} pages).",
            )

        pages: List[PageText] = []
        ocr_pages = 0
        digital_pages = 0
        zoom = OCR_DPI / 72.0
        matrix = fitz.Matrix(zoom, zoom)

        for idx, page in enumerate(pdf, start=1):
            digital_raw = (page.get_text("text", sort=True) or "").strip()
            meaningful_chars = len("".join(digital_raw.split()))

            if meaningful_chars >= 40:
                pages.append(
                    PageText(
                        page_number=idx,
                        method="digital_pdf",
                        raw_text=digital_raw,
                        normalized_text=normalize_page_text(digital_raw),
                    )
                )
                digital_pages += 1
            else:
                pix = page.get_pixmap(matrix=matrix, alpha=False)
                pil = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
                ocr_raw = run_tesseract(pil).strip()
                chosen = ocr_raw or digital_raw
                pages.append(
                    PageText(
                        page_number=idx,
                        method="scanned_pdf_ocr",
                        raw_text=chosen,
                        normalized_text=normalize_page_text(chosen),
                    )
                )
                ocr_pages += 1

        if ocr_pages == 0:
            method = "digital_pdf"
        elif digital_pages == 0:
            method = "scanned_pdf_ocr"
        else:
            method = "mixed_pdf"

        raw_combined = "\n\n".join(p.raw_text for p in pages if p.raw_text).strip()
        doc = ProcessedDocument(
            file_name=file_name,
            checksum=checksum,
            method=method,
            page_count=page_count,
            ocr_pages=ocr_pages,
            pages=pages,
            raw_text=raw_combined,
            unified_text=build_unified_document_text(doc_index, pages),
        )
        _cache_put(checksum, doc)
        return doc
    finally:
        pdf.close()


def process_document(file_name: str, ext: str, data: bytes, checksum: str, doc_index: int) -> ProcessedDocument:
    if ext == ".pdf":
        return process_pdf_bytes(file_name, data, checksum, doc_index)
    if ext == ".docx":
        return process_docx_bytes(file_name, data, checksum, doc_index)
    return process_image_bytes(file_name, data, checksum, doc_index)
