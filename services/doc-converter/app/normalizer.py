from __future__ import annotations

import re
from datetime import datetime
from typing import Optional

BN_TO_EN_DIGITS = str.maketrans("০১২৩৪৫৬৭৮৯", "0123456789")

MONTH_MAP = {
    "jan": 1, "january": 1, "জানুয়ারি": 1, "জানুয়ারি": 1,
    "feb": 2, "february": 2, "ফেব্রুয়ারি": 2, "ফেব্রুয়ারি": 2,
    "mar": 3, "march": 3, "মার্চ": 3,
    "apr": 4, "april": 4, "এপ্রিল": 4,
    "may": 5, "মে": 5,
    "jun": 6, "june": 6, "জুন": 6,
    "jul": 7, "july": 7, "জুলাই": 7,
    "aug": 8, "august": 8, "আগস্ট": 8,
    "sep": 9, "sept": 9, "september": 9, "সেপ্টেম্বর": 9,
    "oct": 10, "october": 10, "অক্টোবর": 10,
    "nov": 11, "november": 11, "নভেম্বর": 11,
    "dec": 12, "december": 12, "ডিসেম্বর": 12,
}

BOARD_ALIASES = {
    "dhaka": "Dhaka", "ঢাকা": "Dhaka",
    "rajshahi": "Rajshahi", "রাজশাহী": "Rajshahi",
    "comilla": "Cumilla", "cumilla": "Cumilla", "কুমিল্লা": "Cumilla",
    "chittagong": "Chattogram", "chattogram": "Chattogram", "চট্টগ্রাম": "Chattogram",
    "sylhet": "Sylhet", "সিলেট": "Sylhet",
    "barisal": "Barishal", "barishal": "Barishal", "বরিশাল": "Barishal",
    "jessore": "Jashore", "jashore": "Jashore", "যশোর": "Jashore",
    "dinajpur": "Dinajpur", "দিনাজপুর": "Dinajpur",
    "mymensingh": "Mymensingh", "ময়মনসিংহ": "Mymensingh", "ময়মনসিংহ": "Mymensingh",
    "madrasah": "Madrasah", "মাদ্রাসা": "Madrasah",
    "technical": "Technical", "কারিগরি": "Technical", "bteb": "Technical",
}


def bn_to_en_digits(text: str) -> str:
    return (text or "").translate(BN_TO_EN_DIGITS)


def clean_whitespace(text: str) -> str:
    return re.sub(r"[ \t]+", " ", (text or "")).strip()


def normalize_date(raw: str) -> Optional[str]:
    if not raw:
        return None
    s = bn_to_en_digits(clean_whitespace(raw)).replace(",", " ")

    # ISO YYYY-MM-DD
    m = re.search(r"\b((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b", s)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        try:
            return datetime(y, mo, d).strftime("%Y-%m-%d")
        except ValueError:
            return None

    # DD/MM/YYYY or DD-MM-YYYY
    m = re.search(r"\b(\d{1,2})[-/.](\d{1,2})[-/.]((?:19|20)\d{2})\b", s)
    if m:
        d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        try:
            return datetime(y, mo, d).strftime("%Y-%m-%d")
        except ValueError:
            return None

    # DD Month YYYY (e.g. 15 Jan 1999 or 15 আগস্ট 1999)
    m = re.search(r"\b(\d{1,2})\s+([A-Za-z\u0980-\u09FF]+)\s+((?:19|20)\d{2})\b", s)
    if m:
        d = int(m.group(1))
        mo_key = m.group(2).lower()
        y = int(m.group(3))
        mo = MONTH_MAP.get(mo_key)
        if mo:
            try:
                return datetime(y, mo, d).strftime("%Y-%m-%d")
            except ValueError:
                return None

    return None


def normalize_board(raw: str) -> str:
    s = clean_whitespace(raw).lower()
    for k, canonical in BOARD_ALIASES.items():
        if k in s:
            return canonical
    return clean_whitespace(raw)


def normalize_year(raw: str) -> Optional[str]:
    s = bn_to_en_digits(raw or "")
    m = re.search(r"\b((?:19[7-9]\d|20[0-3]\d))\b", s)
    return m.group(1) if m else None


def normalize_mobile(raw: str) -> Optional[str]:
    s = bn_to_en_digits(raw or "")
    digits = re.sub(r"\D+", "", s)
    if digits.startswith("8801") and len(digits) == 13:
        digits = digits[2:]
    if len(digits) == 11 and digits.startswith("01"):
        return digits
    return None
