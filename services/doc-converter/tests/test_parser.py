"""Parser tests use realistic certificate/NID text — no OCR needed."""

from app import parser

SSC_EN = """
SECONDARY SCHOOL CERTIFICATE
BOARD OF INTERMEDIATE AND SECONDARY EDUCATION, DHAKA
Name: MD OMAR FARUK
Father's Name: MD ABDUL KARIM
Mother's Name: MST RAHIMA BEGUM
Date of Birth: 12/05/2002
Institute: Dhaka Collegiate School
Roll No: 123456
Registration No: 1234567890
Group: Science
GPA: 5.00
Passing Year: 2018
Board: Dhaka
"""

NID_BN = """
গণপ্রজাতন্ত্রী বাংলাদেশ সরকার
জাতীয় পরিচয়পত্র
নাম: মো. ওমর ফারুক
পিতার নাম: মো. আব্দুল করিম
মাতার নাম: মোছাঃ রহিমা বেগম
জন্ম তারিখ: ১২ মে ২০০২
জাতীয় পরিচয়পত্র নং: ১৯৯০ ১২৩৪ ৫৬৭৮৯
লিঙ্গ: পুরুষ
"""

CV_EN = """
CURRICULUM VITAE
Name: MD OMAR FARUK
Email: omar@example.com
Mobile No: 01712-345678
Designation: Junior Officer
Organization: ABC Limited
Skills: Python, Excel
"""


def test_ssc_certificate_fields():
    result = parser.parse_document(SSC_EN, "ssc.pdf")
    fields = result["fields"]
    assert fields["name"]["value"] == "MD OMAR FARUK"
    assert fields["fatherName"]["value"] == "MD ABDUL KARIM"
    assert fields["motherName"]["value"] == "MST RAHIMA BEGUM"
    assert fields["dob"]["value"] == "2002-05-12"
    assert fields["sscYear"]["value"] == "2018"
    assert fields["sscResultOnly"]["value"] == "5.00"
    assert fields["sscBoard"]["value"] == "Dhaka"
    assert fields["sscGroup"]["value"] == "Science"
    assert fields["sscRoll"]["value"] == "123456"
    assert fields["sscExam"]["value"] == "SSC"
    assert fields["institutionNote"]["value"].startswith("Dhaka Collegiate")
    assert all(entry["status"] in {"found", "review"} for entry in fields.values())


def test_bangla_nid_fields():
    result = parser.parse_document(NID_BN, "nid.jpg")
    assert result["documentType"] == "nid"
    fields = result["fields"]
    assert fields["nameBn"]["value"] == "মো. ওমর ফারুক"
    assert fields["fatherNameBn"]["value"] == "মো. আব্দুল করিম"
    assert fields["dob"]["value"] == "2002-05-12"
    assert fields["gender"]["value"] == "Male"
    assert fields["nid"]["value"] == "1990123456789", "13-digit NID, Bengali digits normalised"


def test_name_is_not_taken_from_fathers_name():
    result = parser.parse_document("Father's Name: MD ABDUL KARIM\nMother's Name: MST RAHIMA", "x.pdf")
    assert "name" not in result["fields"], "no applicant name on this snippet"


def test_cv_detects_contact_and_experience():
    result = parser.parse_document(CV_EN, "cv.pdf")
    assert result["documentType"] == "cv"
    fields = result["fields"]
    assert fields["phone"]["value"] == "01712345678"
    assert fields["email"]["value"] == "omar@example.com"
    assert fields["expDesignation"]["value"] == "Junior Officer"
    assert fields["expOrganization"]["value"] == "ABC Limited"


def test_merge_marks_conflicts_and_agreements():
    first = parser.parse_document(SSC_EN, "a.pdf")
    second = parser.parse_document(NID_BN.replace("২০০২", "২০০১"), "b.pdf")
    merged = parser.merge_documents([first, second], ["a.pdf", "b.pdf"])

    assert merged["fields"]["fatherNameBn"]["status"] == "found"
    assert "dob" in merged["conflicts"], "two different birth dates must conflict"
    assert merged["fields"]["dob"]["status"] == "conflict"
    assert merged["fields"]["dob"]["value"], "a value is still offered for review"
    assert merged["files"] if "files" in merged else True  # shape guard
    assert merged["parserVersion"] == parser.PARSER_VERSION


def test_empty_document_is_honest():
    result = parser.parse_document("", "blank.pdf")
    assert result["fields"] == {}
    assert result["warnings"], "an empty document explains itself"
