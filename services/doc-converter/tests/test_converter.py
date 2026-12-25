from __future__ import annotations

import io
import zipfile

import fitz
from fastapi.testclient import TestClient

from app.document_processor import PageText
from app.main import app
from app.profile_extractor import extract_fields_from_pages, merge_extracted_documents
from app.security import matches_magic_bytes

client = TestClient(app)


def _make_multipage_pdf(pages_text: list[str]) -> bytes:
    doc = fitz.open()
    for text in pages_text:
        page = doc.new_page()
        page.insert_text((50, 72), text, fontsize=11)
    raw = doc.tobytes()
    doc.close()
    return raw


def _make_minimal_docx(paragraphs: list[str]) -> bytes:
    """Create a minimal valid DOCX ZIP containing document.xml paragraphs."""
    body_xml = "".join(
        f"<w:p><w:r><w:t>{p}</w:t></w:r></w:p>" for p in paragraphs
    )
    doc_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        f"<w:body>{body_xml}</w:body></w:document>"
    )
    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        "</Types>"
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="word/document.xml"/>'
        "</Relationships>"
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("_rels/.rels", rels)
        zf.writestr("word/document.xml", doc_xml)
    return buf.getvalue()


def test_health_v2():
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["parser_version"] == "2.0.0"
    assert ".docx" in body["supported_extensions"]


def test_magic_bytes_validation():
    assert matches_magic_bytes(".pdf", b"%PDF-1.7 test") is True
    assert matches_magic_bytes(".docx", b"PK\x03\x04fake") is True
    assert matches_magic_bytes(".png", b"\x89PNG\r\n\x1a\n") is True
    assert matches_magic_bytes(".jpg", b"\xff\xd8\xff\xe0") is True
    assert matches_magic_bytes(".pdf", b"NOT_A_PDF") is False


def test_multipage_pdf_extract_and_provenance():
    pdf_bytes = _make_multipage_pdf([
        "Name: Rahim Ahmed\n"
        "Father's Name: Karim Ahmed\n"
        "Mother's Name: Salma Begum\n"
        "Date of Birth: 15 May 1998\n"
        "NID Number: 1234567890\n"
        "Mobile: 01712345678\n"
        "Email: rahim@example.com\n"
        "Present District: Dhaka\n"
        "Upazila: Mirpur\n"
        "Post Code: 1216\n",
        "Secondary School Certificate (SSC)\n"
        "Board: Dhaka\n"
        "Roll: 123456\n"
        "Group: Science\n"
        "Result: GPA 5.00\n"
        "Passing Year: 2016\n"
        "Work Experience\n"
        "Organization: TechSoft BD\n"
        "Designation: Junior Developer\n"
        "From Date: 2021-01-01\n"
        "To Date: 2022-12-31\n"
        "Organization: National Data Lab\n"
        "Designation: Software Engineer\n"
        "From Date: 2023-01-15\n"
        "To Date: Present\n",
    ])
    res = client.post(
        "/extract",
        files=[("files", ("candidate_cv.pdf", pdf_bytes, "application/pdf"))],
    )
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert "DOCUMENT 1 — PAGE 1" in body["unified_text"]
    assert "DOCUMENT 1 — PAGE 2" in body["unified_text"]
    assert body["profile_data"]["full_name"] == "Rahim Ahmed"
    assert body["profile_data"]["father_name_en"] == "Karim Ahmed"
    assert body["profile_data"]["date_of_birth"] == "1998-05-15"
    assert body["profile_data"]["nid_number"] == "1234567890"
    assert body["profile_data"]["ssc_board"] == "Dhaka"
    assert body["profile_data"]["ssc_passing_year"] == 2016
    assert body["merged_fields"]["full_name"]["source_document"] == "candidate_cv.pdf"
    assert body["merged_fields"]["full_name"]["source_page"] == 1
    assert body["merged_fields"]["ssc_board"]["source_page"] == 2
    assert len(body["work_experiences"]) == 2
    assert body["work_experiences"][0]["organization_name"] == "TechSoft BD"
    assert body["work_experiences"][1]["is_currently_working"] is True


def test_docx_extraction_via_markitdown():
    docx_bytes = _make_minimal_docx([
        "Name: Nusrat Jahan",
        "Father's Name: Kamal Uddin",
        "Email: nusrat@example.com",
        "Computer Skills: MS Word, Excel, PowerPoint",
    ])
    res = client.post(
        "/extract",
        files=[("files", ("profile.docx", docx_bytes, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"))],
    )
    assert res.status_code == 200
    body = res.json()
    assert body["documents"][0]["extraction_method"] == "markitdown_docx"
    assert body["profile_data"]["full_name"] == "Nusrat Jahan"
    assert body["profile_data"]["computer_technical_skills"] == "MS Word, Excel, PowerPoint"


def test_bengali_labels_and_digits():
    pages = [
        PageText(
            page_number=1,
            method="image_ocr",
            raw_text="",
            normalized_text=(
                "নাম: মো. ওমর ফারুক\n"
                "পিতার নাম: আব্দুল করিম\n"
                "মাতার নাম: ফাতেমা বেগম\n"
                "জন্ম তারিখ: ১৫/০৮/১৯৯৮\n"
                "জাতীয় পরিচয়পত্র নম্বর: ১২৩৪৫৬৭৮৯০\n"
                "জেলা: ঢাকা\n"
                "পোস্ট কোড: ১২১৬\n"
            ),
        )
    ]
    parsed = extract_fields_from_pages(pages, source_name="nid_bn.png")
    merged = merge_extracted_documents([parsed])
    pd = merged["profile_data"]
    assert pd["full_name_bn"] == "মো. ওমর ফারুক"
    assert pd["father_name_bn"] == "আব্দুল করিম"
    assert pd["date_of_birth"] == "1998-08-15"
    assert pd["nid_number"] == "1234567890"
    assert pd["present_post_code"] == "1216"


def test_conflict_detection_across_documents():
    d1 = extract_fields_from_pages(
        [PageText(1, "digital_pdf", "", "Name: Hasan Ali\nNID Number: 1234567890")],
        source_name="doc1.pdf",
    )
    d2 = extract_fields_from_pages(
        [PageText(1, "digital_pdf", "", "Name: Hasan Ali Khan\nNID Number: 1234567890")],
        source_name="doc2.pdf",
    )
    merged = merge_extracted_documents([d1, d2])
    assert len(merged["conflicts"]) == 1
    assert merged["conflicts"][0]["key"] == "full_name"
    assert merged["fields"]["full_name"]["validation_status"] == "conflict"
