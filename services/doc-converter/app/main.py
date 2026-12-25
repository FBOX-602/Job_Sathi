from __future__ import annotations

from typing import List, Optional

from fastapi import Depends, FastAPI, File, Form, HTTPException, UploadFile

from .config import OCR_LANGUAGES, TESSERACT_CMD
from .document_processor import process_document
from .profile_extractor import extract_fields_from_pages, merge_extracted_documents
from .security import validate_document_bytes, verify_internal_secret

PARSER_VERSION = "2.0.0"

app = FastAPI(
    title="eApplyBD Offline Document Processing Service",
    version=PARSER_VERSION,
    description=(
        "Self-hosted, AI-free document scanning and extraction pipeline using "
        "Microsoft MarkItDown, PyMuPDF, Pillow, and Tesseract OCR (ben+eng)."
    ),
)


@app.get("/health")
def health():
    return {
        "ok": True,
        "service": "eapplybd-doc-processor",
        "parser_version": PARSER_VERSION,
        "ocr_languages": OCR_LANGUAGES,
        "tesseract_cmd": TESSERACT_CMD,
        "supported_extensions": [".pdf", ".jpg", ".jpeg", ".png", ".docx"],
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
    unified_blocks = []

    for doc_index, f in enumerate(files, start=1):
        raw = await f.read()
        file_name = f.filename or f"document_{doc_index}"
        ext, checksum = validate_document_bytes(file_name, f.content_type, raw)
        processed = process_document(file_name, ext, raw, checksum, doc_index)
        parsed = extract_fields_from_pages(
            processed.pages,
            source_name=file_name,
            doc_type_hint=(doc_type or ""),
        )
        parsed_docs.append(parsed)
        unified_blocks.append(processed.unified_text)

        documents_out.append({
            "doc_index": doc_index,
            "file_name": file_name,
            "checksum": checksum,
            "size_bytes": len(raw),
            "extraction_method": processed.method,
            "page_count": processed.page_count,
            "ocr_pages": processed.ocr_pages,
            "cached": processed.cached,
            "detected_category": parsed["document_category"],
            "raw_text": processed.raw_text,
            "unified_text": processed.unified_text,
            "extracted_text": processed.unified_text,
            "pages": [
                {
                    "page_number": p.page_number,
                    "method": p.method,
                    "raw_text": p.raw_text,
                    "normalized_text": p.normalized_text,
                }
                for p in processed.pages
            ],
            "fields": parsed["fields"],
            "work_experiences": parsed["work_experiences"],
        })

    merged = merge_extracted_documents(parsed_docs)
    unified_text = "\n\n".join(b for b in unified_blocks if b).strip()

    return {
        "ok": True,
        "parser_version": PARSER_VERSION,
        "unified_text": unified_text,
        "documents": documents_out,
        "merged_fields": merged["fields"],
        "profile_data": merged["profile_data"],
        "work_experiences": merged["work_experiences"],
        "conflicts": merged["conflicts"],
    }
