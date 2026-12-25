"""Generate the PoC documents used to compare pdf.js, MarkItDown and OCR.

Everything is produced locally: no network, no LLM, no cloud service. The
Bengali text is drawn with Noto Sans Bengali (OFL) and shaped with HarfBuzz, so
the PDF carries a genuine Unicode text layer — exactly what a bank statement or
an e-NID printout carries.

Run:  python3 fixtures/generate_fixtures.py
"""

from pathlib import Path

from docx import Document
from openpyxl import Workbook
from fpdf import FPDF
from fpdf.fonts import FontFace

HERE = Path(__file__).resolve().parent
FONT = HERE / "fonts" / "NotoSansBengali.ttf"
OUT = HERE / "documents"
OUT.mkdir(exist_ok=True)


def new_pdf():
    pdf = FPDF(format="A4", unit="mm")
    pdf.set_auto_page_break(auto=True, margin=15)
    pdf.add_font("Noto", "", str(FONT))
    pdf.add_font("Noto", "B", str(FONT))
    return pdf


def line(pdf, text, size=11, gap=6):
    pdf.set_font("Noto", size=size)
    pdf.multi_cell(0, gap, text, new_x="LMARGIN", new_y="NEXT")


def nid_pdf():
    pdf = new_pdf()
    pdf.add_page()
    line(pdf, "গণপ্রজাতন্ত্রী বাংলাদেশ সরকার", size=13)
    line(pdf, "জাতীয় পরিচয়পত্র / NATIONAL ID CARD", size=12)
    line(pdf, "")
    line(pdf, "নাম: মোঃ রহিম উদ্দিন")
    line(pdf, "Name: MD RAHIM UDDIN")
    line(pdf, "পিতার নাম: মোঃ করিম উদ্দিন")
    line(pdf, "মাতার নাম: মোসাঃ রহিমা বেগম")
    line(pdf, "জন্ম তারিখ: ১৫/০৮/১৯৯৮")
    line(pdf, "জাতীয় পরিচয়পত্র নং: ১৯৯৮ ২৩৪৫ ৬৭৮৯০ ১২৩৪")  # 17 digits, the e-NID shape
    line(pdf, "রক্তের গ্রুপ: B+")
    line(pdf, "লিঙ্গ: পুরুষ")
    line(pdf, "ঠিকানা: গ্রাম: মিরপুর, ডাকঘর: শেওড়াপাড়া, জেলা: ঢাকা")
    line(pdf, "মোবাইল: ০১৭০০০০০০০০")
    pdf.output(str(OUT / "digital_nid_bn.pdf"))


def marksheet_pdf():
    pdf = new_pdf()
    pdf.add_page()
    line(pdf, "মাধ্যমিক স্কুল সার্টিফিকেট পরীক্ষা ২০১৮", size=12)
    line(pdf, "SECONDARY SCHOOL CERTIFICATE")
    line(pdf, "")
    line(pdf, "বোর্ড: ঢাকা   রোল নং: ১২৩৪৫৬   রেজিস্ট্রেশন নং: ১৯০০১১২৩৪")
    line(pdf, "বিভাগ: বিজ্ঞান   ফলাফল: জিপিএ ৪.৮৩   পাসের সাল: ২০১৮")
    line(pdf, "")
    with pdf.table(
        col_widths=(60, 40, 40, 30), text_align="LEFT", headings_style=FontFace(family="Noto")
    ) as table:
        for row in [
            ("বিষয় / SUBJECT", "পূর্ণ নম্বর", "প্রাপ্ত নম্বর", "গ্রেড"),
            ("বাংলা", "100", "085", "A+"),
            ("ইংরেজি", "100", "078", "A"),
            ("গণিত", "100", "095", "A+"),
            ("বিজ্ঞান", "100", "090", "A+"),
        ]:
            cells = table.row()
            for cell in row:
                cells.cell(cell)
    pdf.add_page()
    line(pdf, "পৃষ্ঠা ২ — অতিরিক্ত তথ্য")
    line(pdf, "প্রতিষ্ঠানের নাম: মিরপুর উচ্চ বিদ্যালয়")
    line(pdf, "প্রধান শিক্ষকের স্বাক্ষর")
    pdf.output(str(OUT / "digital_ssc_marksheet.pdf"))


def cv_pdf():
    pdf = new_pdf()
    pdf.add_page()
    line(pdf, "CURRICULUM VITAE / জীবনবৃত্তান্ত", size=13)
    line(pdf, "Name: MD RAHIM UDDIN")
    line(pdf, "Mobile: 01700000000")
    line(pdf, "Email: rahim@example.com")
    line(pdf, "Nationality: Bangladeshi")
    line(pdf, "Religion: Islam")
    line(pdf, "Marital Status: Married")
    line(pdf, "Date of Birth: 15/08/1998")
    line(pdf, "")
    line(pdf, "EXPERIENCE")
    line(pdf, "Organization: ABC Company")
    line(pdf, "Designation: Manager")
    line(pdf, "From: 01/01/2020")
    line(pdf, "To: 31/12/2021")
    line(pdf, "Organization: XYZ Limited")
    line(pdf, "Designation: Senior Executive")
    line(pdf, "From: 01/01/2022")
    line(pdf, "To: 30/06/2024")
    pdf.add_page()
    line(pdf, "EXPERIENCE (continued)")
    line(pdf, "Organization: DEF Organization")
    line(pdf, "Designation: Officer")
    line(pdf, "From: 01/07/2024")
    line(pdf, "To: Present")
    line(pdf, "")
    line(pdf, "EDUCATION")
    line(pdf, "University: University of Dhaka")
    line(pdf, "Degree: B.Sc in Computer Science")
    line(pdf, "Result: CGPA 3.45")
    line(pdf, "Passing Year: 2019")
    line(pdf, "")
    line(pdf, "Computer Skills: MS Word, Excel, Photoshop")
    pdf.add_page()
    line(pdf, "REFERENCES")
    line(pdf, "Organization: ABC Company")
    line(pdf, "Designation: Head of Operations")
    pdf.output(str(OUT / "digital_cv_3jobs.pdf"))


def docx_file():
    doc = Document()
    doc.add_heading("জাতীয় পরিচয়পত্র (DOCX নমুনা)", level=1)
    doc.add_paragraph("নাম: মোঃ রহিম উদ্দিন")
    doc.add_paragraph("Name: MD RAHIM UDDIN")
    doc.add_paragraph("পিতার নাম: মোঃ করিম উদ্দিন")
    doc.add_paragraph("জন্ম তারিখ: ১৫/০৮/১৯৯৮")
    doc.add_paragraph("NID No: 19982345678901234")
    doc.add_paragraph("Blood Group: B+")
    doc.add_paragraph("Marks:")
    for subject, mark in [("বাংলা", 85), ("English", 78), ("গণিত", 95)]:
        doc.add_paragraph(f"{subject}: {mark}", style="List Bullet")
    doc.save(OUT / "sample_nid.docx")


def xlsx_file():
    book = Workbook()
    sheet = book.active
    sheet.title = "পরীক্ষার ফলাফল"
    rows = [
        ("বিষয় / Subject", "পূর্ণ নম্বর", "প্রাপ্ত নম্বর", "গ্রেড"),
        ("বাংলা", 100, 85, "A+"),
        ("English", 100, 78, "A"),
        ("গণিত", 100, 95, "A+"),
    ]
    for row in rows:
        sheet.append(row)
    book.save(OUT / "sample_marksheet.xlsx")


if __name__ == "__main__":
    nid_pdf()
    marksheet_pdf()
    cv_pdf()
    docx_file()
    xlsx_file()
    for path in sorted(OUT.iterdir()):
        print(path.name, path.stat().st_size, "bytes")
