"""Extractor B/C — Microsoft MarkItDown, local converters only.

The OCR plugin (`markitdown-ocr`) is deliberately NOT installed: it sends page
images to an LLM vision API. The PDF converter used here is pdfminer.six +
pdfplumber, DOCX is mammoth, XLSX is openpyxl — all local, no network calls.

Usage:  python3 bench_markitdown.py <file> [--json]
"""

import json
import resource
import sys
import time
from pathlib import Path

from markitdown import MarkItDown


def extract(path: Path) -> dict:
    before = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    started = time.perf_counter()
    result = MarkItDown().convert(str(path))
    ms = (time.perf_counter() - started) * 1000
    after = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    text = result.text_content or ""
    # MarkItDown separates layout blocks with a blank line; the app's parser
    # reads one line at a time, so keep both forms.
    return {
        "engine": "markitdown (pdfminer.six + pdfplumber)",
        "file": path.name,
        "text": text,
        "chars": len(text),
        "ms": round(ms, 2),
        "peak_rss_mb": round(max(after - before, 0) / 1024, 1),
        "markdown_tables": text.count("| ---") + text.count("|---"),
        "page_count": text.count("\f") + 1,
    }


if __name__ == "__main__":
    target = Path(sys.argv[1])
    data = extract(target)
    if "--json" in sys.argv:
        print(json.dumps(data, ensure_ascii=False))
    else:
        print(f"== {data['file']} | chars {data['chars']} | {data['ms']} ms | tables {data['markdown_tables']}")
        print(data["text"][:800])
