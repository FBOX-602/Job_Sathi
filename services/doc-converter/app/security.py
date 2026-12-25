from __future__ import annotations

import hashlib
import hmac
from pathlib import Path
from typing import Optional

from fastapi import Header, HTTPException

from .config import CONVERTER_INTERNAL_SECRET, MAX_FILE_BYTES

ALLOWED_EXTENSIONS = {".pdf", ".jpg", ".jpeg", ".png", ".docx"}
ALLOWED_MIMES = {
    "application/pdf",
    "image/jpeg",
    "image/png",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/octet-stream",
}


def verify_internal_secret(x_internal_secret: Optional[str] = Header(default=None)) -> None:
    if not CONVERTER_INTERNAL_SECRET:
        return
    if not x_internal_secret or not hmac.compare_digest(x_internal_secret, CONVERTER_INTERNAL_SECRET):
        raise HTTPException(status_code=401, detail="Unauthorized internal service request.")


def matches_magic_bytes(ext: str, data: bytes) -> bool:
    if len(data) < 4:
        return False
    if ext == ".pdf":
        return data[:4] == b"%PDF"
    if ext in {".jpg", ".jpeg"}:
        return data[:3] == b"\xff\xd8\xff"
    if ext == ".png":
        return data[:4] == b"\x89PNG"
    if ext == ".docx":
        # DOCX files are ZIP archives starting with PK\x03\x04
        return data[:4] == b"PK\x03\x04"
    return False


def validate_document_bytes(filename: str, content_type: str | None, data: bytes) -> tuple[str, str]:
    safe_name = Path(filename or "document").name
    ext = Path(safe_name).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported file extension '{ext}'. Allowed: PDF, JPG, JPEG, PNG, DOCX.",
        )

    if not data or len(data) == 0:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")

    if len(data) > MAX_FILE_BYTES:
        mb = round(MAX_FILE_BYTES / (1024 * 1024), 1)
        raise HTTPException(status_code=400, detail=f"File exceeds the {mb} MB limit.")

    mime = (content_type or "").split(";")[0].strip().lower()
    if mime and mime not in ALLOWED_MIMES:
        raise HTTPException(status_code=400, detail=f"Unsupported MIME type: {mime}")

    if not matches_magic_bytes(ext, data):
        raise HTTPException(
            status_code=400,
            detail="File content signature does not match its declared extension.",
        )

    checksum = hashlib.sha256(data).hexdigest()
    return ext, checksum
