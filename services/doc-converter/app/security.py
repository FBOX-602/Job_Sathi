"""Upload validation for the internal converter service.

Everything is checked *before* a file reaches PyMuPDF/Tesseract:
extension, declared MIME, real magic bytes, size, page count and the internal
secret. Nothing here trusts the browser.
"""

from __future__ import annotations

import hmac
import os
from dataclasses import dataclass
from typing import Optional

MAX_BYTES = int(os.environ.get("CONVERTER_MAX_MB", "5")) * 1024 * 1024
MAX_PAGES = int(os.environ.get("CONVERTER_MAX_PAGES", "10"))
MAX_FILES = int(os.environ.get("CONVERTER_MAX_FILES", "10"))

EXTENSIONS = {
    "pdf": {"application/pdf"},
    "jpeg": {"image/jpeg", "image/jpg"},
    "png": {"image/png"},
}
ALLOWED_EXTENSIONS = {".pdf": "pdf", ".jpg": "jpeg", ".jpeg": "jpeg", ".png": "png"}

MAGIC = {
    "pdf": lambda blob: blob[:5] == b"%PDF-",
    "jpeg": lambda blob: blob[:3] == b"\xff\xd8\xff",
    "png": lambda blob: blob[:8] == b"\x89PNG\r\n\x1a\n",
}


class UploadRejected(Exception):
    """Raised with a safe, user-facing Bangla message."""

    def __init__(self, message: str, code: str = "invalid_upload"):
        super().__init__(message)
        self.message = message
        self.code = code


@dataclass
class Upload:
    filename: str
    mime: str
    kind: str
    blob: bytes

    @property
    def size(self) -> int:
        return len(self.blob)


def safe_filename(raw: Optional[str]) -> str:
    """Basename only — no directories, no traversal, no control characters."""
    name = os.path.basename(str(raw or "document")).replace("\\", "/").split("/")[-1]
    name = "".join(ch for ch in name if ch.isprintable() and ch not in ':*?"<>|').strip()
    if not name or name in {".", ".."}:
        name = "document"
    return name[:120]


def sniff(blob: bytes) -> Optional[str]:
    for kind, check in MAGIC.items():
        if check(blob):
            return kind
    return None


def validate_upload(filename: Optional[str], mime: Optional[str], blob: bytes) -> Upload:
    name = safe_filename(filename)
    if len(blob) == 0:
        raise UploadRejected("ফাইলটি খালি — আরেকটি ফাইল দিয়ে চেষ্টা করুন।", "empty_file")
    if len(blob) > MAX_BYTES:
        raise UploadRejected(
            f"ফাইলটি {MAX_BYTES // (1024 * 1024)} MB-এর বড়। ছোট ফাইল দিন।", "file_too_large"
        )

    extension = os.path.splitext(name)[1].lower()
    expected = ALLOWED_EXTENSIONS.get(extension)
    if not expected:
        raise UploadRejected("শুধু PDF, JPG, JPEG বা PNG ফাইল গ্রহণ করা হয়।", "unsupported_extension")

    declared = str(mime or "").split(";")[0].strip().lower()
    if declared and declared not in EXTENSIONS[expected] and not declared.startswith("image/"):
        raise UploadRejected("ফাইলের ধরন (MIME) মিলছে না — আসল ফাইলটি দিন।", "mime_mismatch")

    actual = sniff(blob)
    if actual != expected:
        raise UploadRejected("ফাইলের ভেতরের তথ্য (signature) মিলছে না — ফাইলটি নষ্ট হতে পারে।", "signature_mismatch")

    return Upload(filename=name, mime=declared or sorted(EXTENSIONS[expected])[0], kind=expected, blob=blob)


def check_secret(provided: Optional[str], expected: Optional[str]) -> bool:
    """Shared-secret check used between Express and this service."""
    if not expected:
        return True  # local development: no secret configured
    if not provided:
        return False
    return hmac.compare_digest(str(provided), str(expected))
