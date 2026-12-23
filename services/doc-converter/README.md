# Offline Smart Document Converter & Automatic Profile Builder

Self-hosted, 100% offline OCR & rule-based document parsing microservice (Python FastAPI + PyMuPDF + OpenCV + Pillow + Tesseract OCR `ben+eng`). Zero Generative AI or cloud OCR APIs are used.

## 1. Prerequisites
- **Python 3.11+**
- **Tesseract OCR 5.x** with English (`eng`) and Bengali (`ben`) traineddata files:
  - Windows: `winget install -e --id UB-Mannheim.TesseractOCR`
  - Ubuntu / Debian: `sudo apt-get install -y tesseract-ocr tesseract-ocr-ben tesseract-ocr-eng`
- Place `ben.traineddata` and `eng.traineddata` inside `services/doc-converter/tessdata/` (or set `TESSDATA_PREFIX`).

## 2. Local Setup & Run
```powershell
cd services\doc-converter
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\uvicorn.exe app.main:app --host 127.0.0.1 --port 8001
```

## 3. Environment Variables
### Python FastAPI Service (`services/doc-converter`)
- `TESSERACT_CMD`: Path to `tesseract` binary (auto-detected on Windows/Linux if omitted).
- `TESSDATA_PREFIX`: Directory containing `ben.traineddata` and `eng.traineddata`.
- `OCR_LANGUAGES`: Default `ben+eng`.
- `OCR_DPI`: Default `300`.
- `CONVERTER_INTERNAL_SECRET`: Optional shared secret (`X-Internal-Secret`) verified by FastAPI.

### Node.js Portal (`job_sathi_frontend`)
- `CONVERTER_SERVICE_URL`: URL of the self-hosted Python FastAPI service (default `http://127.0.0.1:8001`).
- `CONVERTER_INTERNAL_SECRET`: Must match the FastAPI service secret.
- `CONVERTER_TIMEOUT_MS`: Default `45000`.

## 4. Database Migration & Backup / Rollback
Before applying the additive SQL migration in Supabase SQL Editor:
1. **Backup:** Take a Supabase database backup / `pg_dump` snapshot first.
2. **Apply Migration:** Run `supabase/migrations/20261225000001_offline_doc_converter.sql`. It only adds `public.document_import_sessions` and `public.document_extractions` with RLS. Existing `profiles`, `client_documents`, `job_circulars`, and `payment_orders` are untouched.
3. **Rollback (if ever needed):**
   ```sql
   drop table if exists public.document_extractions;
   drop table if exists public.document_import_sessions;
   ```
