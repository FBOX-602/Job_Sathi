"""Text normalisation for Bangla + English documents.

Pure functions only: no OCR, no I/O, no network. Everything here is covered by
pytest so the parser above it can stay small.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Optional

BN_DIGITS = "০১২৩৪৫৬৭৮৯"
EN_DIGITS = "0123456789"
_DIGIT_TABLE = str.maketrans(BN_DIGITS, EN_DIGITS)

# Bengali + English month names → month number.
MONTHS = {
    "jan": 1, "january": 1, "জানুয়ারি": 1, "জানুয়ারি": 1,
    "feb": 2, "february": 2, "ফেব্রুয়ারি": 2, "ফেব্রুয়ারি": 2,
    "mar": 3, "march": 3, "মার্চ": 3,
    "apr": 4, "april": 4, "এপ্রিল": 4,
    "may": 5, "মে": 5,
    "jun": 6, "june": 6, "জুন": 6,
    "jul": 7, "july": 7, "জুলাই": 7,
    "aug": 8, "august": 8, "আগস্ট": 8, "আগস্ট": 8,
    "sep": 9, "sept": 9, "september": 9, "সেপ্টেম্বর": 9,
    "oct": 10, "october": 10, "অক্টোবর": 10,
    "nov": 11, "november": 11, "নভেম্বর": 11,
    "dec": 12, "december": 12, "ডিসেম্বর": 12,
}

BOARDS = [
    ("dhaka", "Dhaka"), ("ঢাকা", "Dhaka"),
    ("chittagong", "Chattogram"), ("chatogram", "Chattogram"), ("chattogram", "Chattogram"),
    ("চট্টগ্রাম", "Chattogram"),
    ("rajshahi", "Rajshahi"), ("রাজশাহী", "Rajshahi"),
    ("khulna", "Khulna"), ("খুলনা", "Khulna"),
    ("barishal", "Barishal"), ("barisal", "Barishal"), ("বরিশাল", "Barishal"),
    ("sylhet", "Sylhet"), ("সিলেট", "Sylhet"),
    ("rangpur", "Rangpur"), ("রংপুর", "Rangpur"),
    ("mymensingh", "Mymensingh"), ("ময়মনসিংহ", "Mymensingh"),
    ("madrasah", "Madrasah"), ("মাদ্রাসা", "Madrasah"),
    ("technical", "Technical"), ("টেকনিক্যাল", "Technical"),
    ("dibs", "DIBS (Technical)"),
]

GENDERS = [
    ("female", "Female"), ("মহিলা", "Female"), ("নারী", "Female"), ("মেয়ে", "Female"),
    ("male", "Male"), ("পুরুষ", "Male"), ("ছেলে", "Male"),
    ("other", "Other"), ("অন্যান্য", "Other"),
]


def bn_to_en(value: str) -> str:
    """Convert Bengali numerals to ASCII digits (leaves other characters alone)."""
    if not value:
        return ""
    return str(value).translate(_DIGIT_TABLE)


def clean(value: Optional[str]) -> str:
    """Collapse whitespace, drop stray delimiters and normalise Unicode."""
    if value is None:
        return ""
    text = unicodedata.normalize("NFKC", str(value))
    text = re.sub(r"[\u200b-\u200f\u202a-\u202e]", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    text = text.strip(" :;,.।|-–—_/\\")
    return text


def clean_name(value: Optional[str]) -> str:
    """Names keep their letters, lose labels and trailing punctuation."""
    text = clean(value)
    text = re.sub(r"^(name|নাম|full name|পূর্ণ নাম)\s*[:\-]?\s*", "", text, flags=re.I)
    return text[:120]


def normalize_date(value: Optional[str]) -> Optional[str]:
    """Return YYYY-MM-DD when a real date can be read, else None.

    Understands: 1998-05-12, 12/05/1998, 12-05-1998, 12 May 1998,
    12 মে 1998, May 12, 1998 and Bengali digits.
    """
    text = bn_to_en(clean(value))
    if not text:
        return None

    m = re.search(r"\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b", text)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        return _iso(y, mo, d)

    m = re.search(r"\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b", text)
    if m:
        d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        return _iso(y, mo, d)

    m = re.search(r"\b(\d{1,2})\s+([A-Za-z\u0980-\u09FF]+)\s*,?\s*(\d{4})\b", text)
    if m:
        day, month_word, year = int(m.group(1)), m.group(2).lower(), int(m.group(3))
        month = MONTHS.get(month_word[:12]) or MONTHS.get(month_word[:3])
        if month:
            return _iso(year, month, day)

    m = re.search(r"\b([A-Za-z\u0980-\u09FF]+)\s+(\d{1,2})\s*,?\s*(\d{4})\b", text)
    if m:
        month_word, day, year = m.group(1).lower(), int(m.group(2)), int(m.group(3))
        month = MONTHS.get(month_word[:12]) or MONTHS.get(month_word[:3])
        if month:
            return _iso(year, month, day)

    return None


def _iso(year: int, month: int, day: int) -> Optional[str]:
    if not (1 <= month <= 12):
        return None
    if not (1 <= day <= 31):
        return None
    if not (1900 <= year <= 2100):
        return None
    # Cheap validity check (rejects 31 Feb etc. without importing datetime maths).
    length = [31, 29 if (year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)) else 28,
              31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
    if day > length:
        return None
    return f"{year:04d}-{month:02d}-{day:02d}"


def normalize_year(value: Optional[str]) -> Optional[str]:
    """Four-digit passing year, preferring 1950..current+1."""
    text = bn_to_en(clean(value))
    years = re.findall(r"\b(19\d{2}|20\d{2})\b", text)
    if not years:
        return None
    return years[-1]


def normalize_gpa(value: Optional[str]) -> Optional[str]:
    """GPA / CGPA as a 2-decimal string ("5", "5.0", "৫.০০" → "5.00")."""
    text = bn_to_en(clean(value))
    text = re.sub(r"(?i)\b(gpa|cgpa|জিপিএ|সিজিপিএ)\b", " ", text)
    m = re.search(r"\b(\d{1,2}(?:\.\d{1,2})?)\s*(?:/|out of)?\s*(?:5|4(?:\.00)?)?\b", text)
    if not m:
        return None
    try:
        number = float(m.group(1))
    except ValueError:
        return None
    if number <= 0 or number > 5:
        return None
    return f"{number:.2f}"


def normalize_board(value: Optional[str]) -> str:
    text = clean(value).lower()
    for needle, canonical in BOARDS:
        if needle in text:
            return canonical
    return clean(value)[:60]


def normalize_gender(value: Optional[str]) -> str:
    text = clean(value).lower()
    for needle, canonical in GENDERS:
        if needle in text:
            return canonical
    return ""


def normalize_mobile(value: Optional[str]) -> str:
    text = bn_to_en(re.sub(r"[^\d০-৯+]", "", clean(value)))
    m = re.search(r"(?:\+?88)?0?1[3-9]\d{8}", text)
    return ("0" + m.group(0)[-10:]) if m else ""


def normalize_nid(value: Optional[str]) -> str:
    """NID / birth-registration numbers keep digits only (10, 13 or 17 digits)."""
    digits = bn_to_en(re.sub(r"[^0-9০-৯]", "", clean(value)))
    return digits if len(digits) in (10, 13, 17) else ""


def normalize_email(value: Optional[str]) -> str:
    m = re.search(r"[\w.+-]+@[\w-]+\.[\w.-]+", clean(value))
    return m.group(0).lower() if m else ""


def group_of(text: str) -> str:
    """SSC/HSC group: Science / Humanities / Business Studies."""
    low = clean(text).lower()
    if re.search(r"science|বিজ্ঞান", low):
        return "Science"
    if re.search(r"humanities|arts|মানবিক", low):
        return "Humanities"
    if re.search(r"business|commerce|ব্যবসায়|ব্যবসায়", low):
        return "Business Studies"
    return ""
