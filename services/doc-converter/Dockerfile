# Self-hosted OCR service (Tesseract ben+eng). CPU only, no cloud calls.
# Not built in the dev sandbox (no Docker daemon) — build on the target host.
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    CONVERTER_TESSERACT_LANG=ben+eng \
    CONVERTER_OCR_DPI=300

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tesseract-ocr \
      tesseract-ocr-ben \
      tesseract-ocr-eng \
      libgl1 \
      libglib2.0-0 \
      fonts-noto-core \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /srv/doc-converter
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app

EXPOSE 8001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8001/health', timeout=3).status == 200 else 1)"

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8001"]
