from __future__ import annotations

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DEFAULT_TESSDATA_DIR = BASE_DIR / "tessdata"

WINDOWS_TESSERACT_CANDIDATES = [
    r"C:\Program Files\Tesseract-OCR\tesseract.exe",
    r"C:\Program Files (x86)\Tesseract-OCR\tesseract.exe",
]


def resolve_tesseract_cmd() -> str:
    env_cmd = os.getenv("TESSERACT_CMD", "").strip()
    if env_cmd:
        return env_cmd
    for candidate in WINDOWS_TESSERACT_CANDIDATES:
        if os.path.exists(candidate):
            return candidate
    return "tesseract"


def resolve_tessdata_prefix() -> str:
    env_dir = os.getenv("TESSDATA_PREFIX", "").strip()
    if env_dir:
        return env_dir
    if DEFAULT_TESSDATA_DIR.exists():
        return str(DEFAULT_TESSDATA_DIR)
    return ""


TESSERACT_CMD = resolve_tesseract_cmd()
TESSDATA_PREFIX = resolve_tessdata_prefix()
OCR_LANGUAGES = os.getenv("OCR_LANGUAGES", "ben+eng").strip() or "ben+eng"
OCR_DPI = max(150, min(400, int(os.getenv("OCR_DPI", "300"))))
MAX_FILE_BYTES = max(1024 * 1024, int(os.getenv("CONVERTER_MAX_FILE_BYTES", str(10 * 1024 * 1024))))
MAX_PDF_PAGES = max(1, min(50, int(os.getenv("CONVERTER_MAX_PDF_PAGES", "25"))))
CONVERTER_INTERNAL_SECRET = os.getenv("CONVERTER_INTERNAL_SECRET", "").strip()
CACHE_MAX_ENTRIES = max(16, int(os.getenv("CONVERTER_CACHE_SIZE", "128")))
