# doc-converter (self-hosted OCR service)

Internal FastAPI service behind the portal's **অফলাইন স্মার্ট ডকুমেন্ট স্ক্যানার**.
It reads PDF / JPG / PNG documents with PyMuPDF + Tesseract (`ben+eng`), parses
Bangla + English label/value pairs with plain rules, and returns a field draft.
The Node portal decides what is saved — and only after the customer confirms.

Nothing in here calls a cloud API. No GenAI, no Google Vision, no Azure.

## Run it locally

```bash
cd services/doc-converter
python -m venv .venv && . .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -r requirements.txt
export CONVERTER_INTERNAL_SECRET="$(python -c 'import secrets;print(secrets.token_hex(32))')"
uvicorn app.main:app --host 127.0.0.1 --port 8001
curl -s http://127.0.0.1:8001/health | python -m json.tool
```

`/health` reports whether the OCR engine is actually usable:

```json
{
  "ok": true,
  "service": "doc-converter",
  "engine": { "pymupdf": true, "tesseract": true, "lang": "ben+eng", "problems": [] }
}
```

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `CONVERTER_INTERNAL_SECRET` | *(empty)* | Shared secret. When set, `/extract` requires `X-Internal-Secret`. **Set it in production.** |
| `CONVERTER_TESSERACT_CMD` | `tesseract` | Full path on Windows, e.g. `C:\Program Files\Tesseract-OCR\tesseract.exe` |
| `CONVERTER_TESSERACT_LANG` | `ben+eng` | Traineddata languages to load |
| `CONVERTER_OCR_DPI` | `300` | Rasterisation DPI for scanned pages |
| `CONVERTER_MAX_MB` | `5` | Per-file limit |
| `CONVERTER_MAX_FILES` | `10` | Files per request |
| `CONVERTER_MAX_PAGES` | `10` | Pages read per file |
| `CONVERTER_MAX_PDF_PAGES` | *(unset)* | Hard cap for PDFs that merely *look* digital |

## Endpoints

- `GET /health` — version, parser version, engine availability, limits.
- `POST /extract` — multipart `files` (+ optional `X-Internal-Secret`).

Response (abridged):

```json
{
  "ok": true,
  "service": "doc-converter",
  "version": "2026-12-25.1",
  "parserVersion": "2026-12-25.1",
  "files": [
    {
      "filename": "nid.png",
      "engine": "ocr",
      "documentType": "nid",
      "examLevel": null,
      "fields": { "nameBn": { "value": "মো. ওমর ফারুক", "status": "found", "confidence": 0.9 } },
      "text": "…raw OCR text (≤20000 chars)…"
    }
  ],
  "draft": { "fields": {}, "conflicts": {}, "warnings": [], "parserVersion": "2026-12-25.1" }
}
```

Field status is `found` | `review` | `conflict`; `draft.conflicts[field]` lists the
competing values so the UI can ask the customer.

## Tests

```bash
python -m pytest tests -q      # 24 tests: normaliser, security, parser, API
```

Parser tests feed synthetic SSC / NID / CV text, so they pass without Tesseract.
The OCR path itself is exercised by the manual checklist in
`docs/HANDOFF_DOC_CONVERTER.md` (the sandbox used for development has no
Tesseract binary and no Docker).

## Docker

```bash
docker build -t job-sathi-doc-converter services/doc-converter
docker run -d --name doc-converter -p 127.0.0.1:8001:8001 \
  -e CONVERTER_INTERNAL_SECRET=change-me job-sathi-doc-converter
```

The image installs `tesseract-ocr` + `tesseract-ocr-ben`. It has not been built in
this development sandbox (no Docker daemon available) — build it once on the
target host and keep the build log with the deployment notes.
