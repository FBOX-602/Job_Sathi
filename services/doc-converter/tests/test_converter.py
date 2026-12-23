from __future__ import annotations

import io
import os
import sys
from pathlib import Path

import fitz
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.main import app  # noqa: E402
from app.normalizer import bn_to_en_digits, normalize_board, normalize_date, normalize_mobile, normalize_year  # noqa: E402
from app.parser import merge_extracted_documents, parse_single_document  # noqa: E402

client = TestClient(app)


def make_digital_pdf(lines: list[str]) -> bytes:
    doc = fitz.open()
    page = doc.new_page()
    y = 60
    for line in lines:
        page.insert_text((50, y), line, fontsize=12)
        y += 22
    buf = doc.tobytes()
    doc.close()
    return buf


def make_image_bytes(lines: list[str], fmt: str = "PNG", rotate_deg: float = 0.0) -> bytes:
    img = Image.new("RGB", (1100, 650), color="white")
    draw = ImageDraw.Draw(img)
    try:
        font = ImageFont.truetype("arial.ttf", 28)
    except Exception:
        font = ImageFont.load_default()
    y = 50
    for line in lines:
        draw.text((50, y), line, fill="black", font=font)
        y += 48
    if rotate_deg:
        img = img.rotate(rotate_deg, expand=True, fillcolor="white")
    out = io.BytesIO()
    img.save(out, format=fmt)
    return out.getvalue()


def test_health_endpoint():
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert "ben" in body["ocr_languages"]
    assert "eng" in body["ocr_languages"]


def test_normalizers():
    assert bn_to_en_digits("০১৫৮১৫০৩৫২২") == "01581503522"
    assert normalize_date("15/08/1999") == "1999-08-15"
    assert normalize_date("১৫-০৮-১৯৯৯") == "1999-08-15"
    assert normalize_date("10 Dec 2001") == "2001-12-10"
    assert normalize_board("ঢাকা বোর্ড") == "Dhaka"
    assert normalize_board("Comilla") == "Cumilla"
    assert normalize_year("২০১৮") == "2018"
    assert normalize_mobile("+8801712-345678") == "01712345678"


def test_digital_pdf_ssc_extraction():
    pdf_bytes = make_digital_pdf([
        "SECONDARY SCHOOL CERTIFICATE EXAMINATION",
        "Board: Dhaka",
        "Name: MD OMAR FARUK",
        "Father's Name: MD ABDUL KARIM",
        "Mother's Name: MRS FATEMA BEGUM",
        "Date of Birth: 15/08/1999",
        "Roll No: 123456",
        "Registration No: 1510987654",
        "Group: Science",
        "Passing Year: 2016",
        "GPA: 5.00",
    ])
    res = client.post(
        "/extract",
        files=[("files", ("ssc_cert.pdf", pdf_bytes, "application/pdf"))],
    )
    assert res.status_code == 200
    data = res.json()
    doc = data["documents"][0]
    assert doc["extraction_method"] == "digital_pdf"
    assert doc["detected_category"] == "ssc_certificate"
    fields = data["merged_fields"]
    assert fields["name"]["value"] == "MD OMAR FARUK"
    assert fields["fatherName"]["value"] == "MD ABDUL KARIM"
    assert fields["motherName"]["value"] == "MRS FATEMA BEGUM"
    assert fields["dob"]["value"] == "1999-08-15"
    assert fields["sscBoard"]["value"] == "Dhaka"
    assert fields["sscRoll"]["value"] == "123456"
    assert fields["sscGroup"]["value"] == "Science"
    assert fields["sscYear"]["value"] == "2016"
    assert fields["sscResultOnly"]["value"] == "GPA 5.00"


def test_image_ocr_nid_extraction_and_cache():
    img_bytes = make_image_bytes([
        "National ID Card",
        "Name: NUSRAT JAHAN",
        "Father Name: KAMAL UDDIN",
        "Mother Name: SALMA AKTER",
        "Date of Birth: 20/05/2000",
        "NID No: 1998765432",
    ], fmt="PNG")

    res1 = client.post("/extract", files=[("files", ("nid.png", img_bytes, "image/png"))])
    assert res1.status_code == 200
    d1 = res1.json()["documents"][0]
    assert d1["extraction_method"] == "image_ocr"
    assert d1["cached"] is False
    assert d1["detected_category"] == "nid"
    mf = res1.json()["merged_fields"]
    assert mf["dob"]["value"] == "2000-05-20"
    assert mf["nid"]["value"] == "1998765432"

    # Second identical upload hits checksum cache
    res2 = client.post("/extract", files=[("files", ("nid.png", img_bytes, "image/png"))])
    assert res2.status_code == 200
    assert res2.json()["documents"][0]["cached"] is True


def test_rotated_jpeg_ocr():
    jpg_bytes = make_image_bytes([
        "HIGHER SECONDARY CERTIFICATE",
        "Board: Rajshahi",
        "Name: ARIF HOSSAIN",
        "Roll No: 654321",
        "Passing Year: 2020",
        "GPA: 4.83",
    ], fmt="JPEG", rotate_deg=3.0)

    res = client.post("/extract", files=[("files", ("hsc.jpg", jpg_bytes, "image/jpeg"))])
    assert res.status_code == 200
    mf = res.json()["merged_fields"]
    assert mf["hscBoard"]["value"] == "Rajshahi"
    assert mf["hscYear"]["value"] == "2020"


def test_bangla_mixed_parser_and_conflicts():
    doc1 = parse_single_document(
        "জাতীয় পরিচয়পত্র\nনাম: মো. ওমর ফারুক\nপিতার নাম: মো. আব্দুল করিম\nজন্ম তারিখ: ১৫/০৮/১৯৯৯\nএনআইডি: ১২৩৪৫৬৭৮৯০",
        source_name="nid.jpg",
    )
    doc2 = parse_single_document(
        "SECONDARY SCHOOL CERTIFICATE\nBoard: Cumilla\nName: MD OMAR FARUK\nDate of Birth: 16/08/1999\nPassing Year: 2016\nGPA: 4.90",
        source_name="ssc.pdf",
    )
    assert doc1["fields"]["nameBn"]["value"] == "মো. ওমর ফারুক"
    assert doc1["fields"]["nid"]["value"] == "1234567890"
    merged = merge_extracted_documents([doc1, doc2])
    assert merged["fields"]["dob"]["status"] == "conflict"
    assert len(merged["conflicts"]) == 1


def test_security_rejects_bad_signatures_and_unsupported_files():
    # Fake PDF magic bytes
    res1 = client.post("/extract", files=[("files", ("evil.pdf", b"NOT_A_PDF_FILE", "application/pdf"))])
    assert res1.status_code == 400

    # Disallowed extension
    res2 = client.post("/extract", files=[("files", ("script.exe", b"MZ\x90\x00", "application/octet-stream"))])
    assert res2.status_code == 400

    # Corrupted PNG
    res3 = client.post("/extract", files=[("files", ("bad.png", b"\x89PNG\r\n\x1a\nCORRUPT", "image/png"))])
    assert res3.status_code == 400
