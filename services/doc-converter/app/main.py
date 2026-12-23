from __future__ import annotations

from typing import List, Optional

from fastapi import Depends, FastAPI, File, Form, HTTPException, UploadFile

from .config import OCR_LANGUAGES, TESSERACT_CMD
from .ocr_engine import extract_document_text
from .parser import merge_extracted_documents, parse_single_document
from .security import validate_document_bytes, verify_internal_secret

app = FastAPI(
    title="Offline Smart Document Converter",
    version="1.0.0",
    description="Self-hosted offline OCR (PyMuPDF + OpenCV + Tesseract ben+eng) & rule-based profile parser.",
)

PARSER_VERSION = "1.0.0"


@app.get("/health")
def health():
    return {
        "ok": True,
        "service": "offline-doc-converter",
        "parser_version": PARSER_VERSION,
        "ocr_languages": OCR_LANGUAGES,
        "tesseract_cmd": TESSERACT_CMD,
    }


@app.post("/extract", dependencies=[Depends(verify_internal_secret)])
async def extract_documents(
    files: List[UploadFile] = File(...),
    doc_type: Optional[str] = Form(default=""),
):
    if not files:
        raise HTTPException(status_code=400, detail="At least one document file is required.")
    if len(files) > 10:
        raise HTTPException(status_code=400, detail="At most 10 documents can be processed per batch.")

    documents_out = []
    parsed_docs = []

    for f in files:
        raw = await f.read()
        ext, checksum = validate_document_bytes(f.filename or "document", f.content_type, raw)
        ocr_res = extract_document_text(ext, raw, checksum)
        parsed = parse_single_document(ocr_res.text, doc_type_hint=(doc_type or ""), source_name=f.filename or "document")
        parsed_docs.append(parsed)
        documents_out.append({
            "file_name": f.filename or "document",
            "checksum": checksum,
            "size_bytes": len(raw),
            "extraction_method": ocr_res.method,
            "page_count": ocr_res.page_count,
            "ocr_pages": ocr_res.ocr_pages,
            "cached": ocr_res.cached,
            "detected_category": parsed["document_category"],
            "extracted_text": ocr_res.text,
            "fields": parsed["fields"],
        })

    merged = merge_extracted_documents(parsed_docs)

    return {
        "ok": True,
        "parser_version": PARSER_VERSION,
        "documents": documents_out,
        "merged_fields": merged["fields"],
        "conflicts": merged["conflicts"],
    }
