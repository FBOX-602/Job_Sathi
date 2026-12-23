"""Internal FastAPI service: offline OCR + rule-based profile extraction.

Run (from `services/doc-converter`):

    uvicorn app.main:app --host 127.0.0.1 --port 8001

The service is **internal**: Express calls it server-to-server with
`X-Internal-Secret`. It never talks to the browser, never stores documents and
never calls an external API.
"""

from __future__ import annotations

import os
import time
from typing import List, Optional

from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.responses import JSONResponse

from . import ocr_engine, parser
from .security import MAX_FILES, UploadRejected, check_secret, validate_upload

SERVICE_VERSION = "2026-12-25.1"
INTERNAL_SECRET = os.environ.get("CONVERTER_INTERNAL_SECRET", "")

app = FastAPI(
    title="Offline Document Converter",
    version=SERVICE_VERSION,
    description="Self-hosted OCR + rule-based parser for eApplyBD (no external AI).",
)


@app.get("/health")
def health():
    return {
        "ok": True,
        "service": "doc-converter",
        "version": SERVICE_VERSION,
        "parserVersion": parser.PARSER_VERSION,
        "requireSecret": bool(INTERNAL_SECRET),
        "engine": ocr_engine.availability(),
        "limits": {
            "maxFiles": MAX_FILES,
            "maxMb": int(os.environ.get("CONVERTER_MAX_MB", "5")),
            "maxPdfPages": int(os.environ.get("CONVERTER_MAX_PDF_PAGES", "10")),
            "lang": ocr_engine.TESSERACT_LANG,
        },
    }


@app.post("/extract")
async def extract(
    files: List[UploadFile] = File(..., description="PDF / JPG / PNG (max 10)"),
    x_internal_secret: Optional[str] = Header(default=None),
):
    started = time.time()
    if not check_secret(x_internal_secret, INTERNAL_SECRET):
        raise HTTPException(status_code=401, detail="invalid internal secret")

    if not files:
        raise HTTPException(status_code=400, detail="কোনো ফাইল পাঠানো হয়নি।")
    if len(files) > MAX_FILES:
        raise HTTPException(status_code=400, detail=f"একবারে সর্বোচ্চ {MAX_FILES}টি ফাইল পাঠানো যায়।")

    results = []
    for item in files:
        blob = await item.read()
        try:
            upload = validate_upload(item.filename, item.content_type, blob)
        except UploadRejected as rejection:
            return JSONResponse(
                status_code=400,
                content={"error": rejection.message, "code": rejection.code, "filename": item.filename},
            )

        try:
            extracted = ocr_engine.extract_text(upload)
        except ocr_engine.OcrUnavailable as exc:
            return JSONResponse(
                status_code=503,
                content={
                    "error": str(exc),
                    "code": "ocr_unavailable",
                    "filename": upload.filename,
                    "hint": "সার্ভারে Tesseract + ben/eng ভাষা প্যাক ইনস্টল করা আছে কি না দেখুন (GET /health)।",
                },
            )

        parsed = parser.parse_document(extracted["text"], upload.filename)
        results.append(
            {
                "filename": upload.filename,
                "mimeType": upload.mime,
                "size": upload.size,
                "checksum": extracted.get("checksum"),
                "engine": extracted.get("engine"),
                "pages": extracted.get("pages", 1),
                "cached": extracted.get("cached", False),
                "durationMs": extracted.get("durationMs", 0),
                "text": extracted["text"][:20000],
                "documentType": parsed["documentType"],
                "examLevel": parsed["examLevel"],
                "fields": parsed["fields"],
                "warnings": parsed["warnings"],
            }
        )

    draft = parser.merge_documents(results, [item["filename"] for item in results])
    return {
        "ok": True,
        "service": "doc-converter",
        "version": SERVICE_VERSION,
        "parserVersion": parser.PARSER_VERSION,
        "elapsedMs": int((time.time() - started) * 1000),
        "files": results,
        "draft": draft,
    }
