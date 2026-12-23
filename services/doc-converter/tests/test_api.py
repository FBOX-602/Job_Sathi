import importlib

from fastapi.testclient import TestClient

from app import ocr_engine


def make_client(monkeypatch, secret="test-secret"):
    monkeypatch.setenv("CONVERTER_INTERNAL_SECRET", secret)
    import app.main as main

    importlib.reload(main)
    return TestClient(main.app)


def test_health_reports_engine(monkeypatch):
    client = make_client(monkeypatch)
    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["service"] == "doc-converter"
    assert body["requireSecret"] is True
    assert "engine" in body and "limits" in body


def test_extract_requires_secret(monkeypatch):
    client = make_client(monkeypatch)
    png = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    response = client.post("/extract", files={"files": ("nid.png", png, "image/png")})
    assert response.status_code == 401


def test_extract_returns_parsed_fields(monkeypatch):
    client = make_client(monkeypatch)

    def fake_extract(upload):
        return {
            "text": "Name: MD OMAR FARUK\nFather's Name: MD ABDUL KARIM\nGPA: 5.00\nPassing Year: 2018",
            "engine": "ocr",
            "pages": 1,
            "ocrPages": 1,
            "checksum": "abc",
            "durationMs": 5,
            "cached": False,
        }

    monkeypatch.setattr(ocr_engine, "extract_text", fake_extract)
    png = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    response = client.post(
        "/extract",
        files={"files": ("ssc.png", png, "image/png")},
        headers={"X-Internal-Secret": "test-secret"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["files"][0]["filename"] == "ssc.png"
    assert body["draft"]["fields"]["name"]["value"] == "MD OMAR FARUK"


def test_extract_rejects_disguised_files(monkeypatch):
    client = make_client(monkeypatch)
    response = client.post(
        "/extract",
        files={"files": ("evil.png", b"%PDF-1.7 not really png", "image/png")},
        headers={"X-Internal-Secret": "test-secret"},
    )
    assert response.status_code == 400
    assert response.json()["code"] == "signature_mismatch"


def test_ocr_missing_returns_503(monkeypatch):
    client = make_client(monkeypatch)

    def boom(upload):
        raise ocr_engine.OcrUnavailable("Tesseract নেই")

    monkeypatch.setattr(ocr_engine, "extract_text", boom)
    png = b"\x89PNG\r\n\x1a\n" + b"0" * 16
    response = client.post(
        "/extract",
        files={"files": ("nid.png", png, "image/png")},
        headers={"X-Internal-Secret": "test-secret"},
    )
    assert response.status_code == 503
    assert response.json()["code"] == "ocr_unavailable"
