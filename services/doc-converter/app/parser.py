"""Rule-based extraction of profile fields from Bangla/English documents.

No AI, no cloud service — only:
  * label dictionaries (Bangla + English),
  * regular expressions,
  * document-type detection,
  * the normalisers in `normalizer.py`.

The keys produced here are the **exact input names of the existing profile
form** (`public/profile.html`), so the Node API can merge an approved draft
straight into `profiles.application_data` without a second mapping table.

Every field carries its own status so the review UI can be honest:

    found    — an explicit label on the document matched a valid value
    review   — the value was inferred (pattern / document type), needs a look
    conflict — two documents disagree; the customer must pick
"""

from __future__ import annotations

import re
from typing import Dict, Iterable, List, Optional

from . import normalizer as nz

PARSER_VERSION = "2026-12-25.1"

EXAM_KEYWORDS = {
    "ssc": [
        "secondary school certificate", "ssc", "মাধ্যমিক সার্টিফিকেট", "মাধ্যমিক",
        "দাখিল", "dakhil",
    ],
    "hsc": [
        "higher secondary certificate", "hsc", "উচ্চ মাধ্যমিক", "উচ্চমাধ্যমিক",
        "আলিম", "alim",
    ],
    "graduate": [
        "bachelor", "honours", "honors", "স্নাতক", "degree pass", "ডিগ্রি",
        "b.sc", "bsc", "b.a", "ba (", "bba", "bss",
    ],
    "masters": ["master", "masters", "স্নাতকোত্তর", "m.a", "m.sc", "msc", "mba", "এমএ", "এমএসসি"],
}

TYPE_HINTS = {
    "nid": ["national id", "nid", "জাতীয় পরিচয়পত্র", "এনআইডি", "smart card", "identity card"],
    "birth_certificate": ["birth registration", "জন্ম নিবন্ধন", "birth certificate", "জন্মনিবন্ধন"],
    "passport": ["passport", "পাসপোর্ট"],
    "cv": ["curriculum vitae", "resume", "সিভি", "জীবনবৃত্তান্ত"],
    "experience": ["experience certificate", "অভিজ্ঞতা সনদ", "work experience"],
}

# Labels are listed most-specific first so "Father's Name" never matches "Name".
LABELS = {
    "fatherNameBn": ["পিতার নাম", "পিতা"],
    "fatherName": ["father's name", "fathers name", "father name", "father"],
    "motherNameBn": ["মাতার নাম", "মাতা"],
    "motherName": ["mother's name", "mothers name", "mother name", "mother"],
    "spouseName": ["spouse's name", "spouse name", "স্বামীর নাম", "স্ত্রীর নাম"],
    "nameBn": ["নাম (বাংলা)", "বাংলায় নাম", "নাম"],
    "name": ["name in english", "applicant's name", "applicant name", "full name", "name"],
    "nid": ["national id no", "nid no", "nid number", "জাতীয় পরিচয়পত্র নং", "এনআইডি নং", "nid", "জাতীয় পরিচয়পত্র"],
    "birthReg": ["birth registration no", "birth reg", "জন্ম নিবন্ধন নং", "জন্ম নিবন্ধন"],
    "passport": ["passport no", "passport number", "পাসপোর্ট নং", "পাসপোর্ট"],
    "phone": ["mobile no", "mobile number", "contact no", "phone", "মোবাইল নং", "মোবাইল", "ফোন"],
    "email": ["e-mail", "email", "ই-মেইল", "ইমেইল"],
    "dob": ["date of birth", "birth date", "জন্ম তারিখ", "জন্মতারিখ", "dob"],
    "gender": ["gender", "sex", "লিঙ্গ"],
    "sscRoll": ["ssc roll", "roll no", "রোল নং", "রোল নম্বর", "রোল"],
    "sscBoard": ["board", "বোর্ড"],
    "sscGroup": ["group", "বিভাগ", "গ্রুপ"],
    "sscResultOnly": ["gpa", "cgpa", "result", "জিপিএ", "ফলাফল", "ফল"],
    "sscYear": ["passing year", "year of passing", "pass year", "পাসের সাল", "পাশের সাল"],
    "gradUniversity": ["university", "বিশ্ববিদ্যালয়"],
    "gradResult": ["cgpa", "gpa", "জিপিএ"],
    "gradSubject": ["subject", "বিষয়", "বিভাগ"],
    "gradYear": ["year of passing", "passing year", "পাসের সাল"],
    "gradExam": ["degree", "bachelor", "ডিগ্রি", "স্নাতক"],
    "expDesignation": ["designation", "পদবী"],
    "expOrganization": ["organization", "organisation", "company", "প্রতিষ্ঠান"],
}

INSTITUTION_LABELS = ["institute", "school", "college", "institution", "প্রতিষ্ঠানের নাম", "বিদ্যালয়", "কলেজ"]

NAME_BLOCKERS = ["father", "mother", "spouse", "husband", "wife", "পিতা", "মাতা", "স্বামী", "স্ত্রী", "institute", "school", "college"]

DATE_RE = re.compile(r"(\d{1,2}[-/.]\d{1,2}[-/.]\d{4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}\s+[A-Za-z\u0980-\u09FF]+\s*,?\s*\d{4})")
NID_RE = re.compile(r"\b(\d{17}|\d{13}|\d{10})\b")
BENGALI_RE = re.compile(r"[\u0980-\u09FF]")
PHONE_RE = re.compile(r"(?:\+?88)?0?1[3-9]\d{8}")
EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")


def _lines(text: str) -> List[str]:
    return [line for line in (nz.clean(part) for part in (text or "").splitlines()) if line]


def _field(value: str, status: str, confidence: float, source: str) -> Dict[str, object]:
    return {"value": value, "status": status, "confidence": round(confidence, 2), "source": source}


def _label_value(lines: Iterable[str], labels: List[str], *, blockers: Optional[List[str]] = None, max_len: int = 120):
    """First `<label> : <value>` hit, preferring the most specific label."""
    blocker_list = blockers or []
    for label in labels:
        for line in lines:
            low = line.lower()
            idx = low.find(label.lower())
            if idx == -1:
                continue
            if any(block in low for block in blocker_list):
                continue
            rest = line[idx + len(label):]
            if not re.match(r"^\s*[:\-–—|.]?\s*\S", rest):
                continue
            value = nz.clean(rest.lstrip(" :\t:-–—|."))
            if value and len(value) <= max_len:
                return value, label
    return "", ""


def detect_document_type(text: str) -> str:
    low = nz.clean(text).lower()
    if not low:
        return "other"
    for doc_type, hints in TYPE_HINTS.items():
        if any(hint in low for hint in hints):
            # A CV also mentions school names; the CV hint wins only when present.
            if doc_type == "cv" and not any(h in low for h in ("curriculum vitae", "resume", "সিভি")):
                continue
            return doc_type
    for level in ("masters", "graduate", "hsc", "ssc"):
        if any(keyword in low for keyword in EXAM_KEYWORDS[level]):
            return "certificate"
    return "other"


def detect_exam_level(text: str) -> str:
    low = nz.clean(text).lower()
    for level in ("masters", "graduate", "hsc", "ssc"):
        if any(keyword in low for keyword in EXAM_KEYWORDS[level]):
            return level
    return ""


def _extract_institution(lines: List[str]) -> str:
    value, _ = _label_value(lines, INSTITUTION_LABELS, max_len=140)
    return value


def parse_document(text: str, filename: str = "") -> Dict[str, object]:
    """Extract fields from one document's text."""
    lines = _lines(text)
    flat = nz.clean(" ".join(lines))
    doc_type = detect_document_type(text)
    level = detect_exam_level(text)
    fields: Dict[str, Dict[str, object]] = {}
    warnings: List[str] = []

    # ---------------------------------------------------------- personal
    name, src = _label_value(lines, LABELS["name"], blockers=NAME_BLOCKERS, max_len=80)
    if name:
        fields["name"] = _field(nz.clean_name(name), "found", 0.95, src)
    name_bn, src = _label_value(lines, LABELS["nameBn"], blockers=NAME_BLOCKERS, max_len=80)
    if name_bn:
        fields["nameBn"] = _field(nz.clean_name(name_bn), "found", 0.9, src)

    father, src = _label_value(lines, LABELS["fatherName"], max_len=80)
    if father:
        fields["fatherName"] = _field(nz.clean_name(father), "found", 0.95, src)
    father_bn, src = _label_value(lines, LABELS["fatherNameBn"], max_len=80)
    if father_bn:
        fields["fatherNameBn"] = _field(nz.clean_name(father_bn), "found", 0.9, src)

    mother, src = _label_value(lines, LABELS["motherName"], max_len=80)
    if mother:
        fields["motherName"] = _field(nz.clean_name(mother), "found", 0.95, src)
    mother_bn, src = _label_value(lines, LABELS["motherNameBn"], max_len=80)
    if mother_bn:
        fields["motherNameBn"] = _field(nz.clean_name(mother_bn), "found", 0.9, src)

    # Bangladeshi documents print one name in one script. A Latin-script name
    # belongs in the English field even when the label was the Bangla one.
    for bn_key, en_key in (("nameBn", "name"), ("fatherNameBn", "fatherName"), ("motherNameBn", "motherName")):
        bn_field = fields.get(bn_key)
        if bn_field and en_key not in fields and not BENGALI_RE.search(str(bn_field["value"])):
            fields[en_key] = {**bn_field, "confidence": round(min(float(bn_field["confidence"]), 0.85), 2)}
            del fields[bn_key]

    # ------------------------------------------------------------- dates
    dob_raw, dob_src = _label_value(lines, LABELS["dob"], max_len=40)
    dob = nz.normalize_date(dob_raw) if dob_raw else None
    if not dob and doc_type in {"nid", "birth_certificate"}:
        for line in lines:
            candidate = nz.normalize_date(line)
            if candidate and candidate[6:8] != "02":  # avoid issue dates in "01 Jan 2020" style
                dob, dob_src, _ = candidate, "document date", 1
                break
    if not dob and doc_type == "nid":
        for match in DATE_RE.finditer(flat):
            parsed = nz.normalize_date(match.group(1))
            if parsed and 1940 <= int(parsed[:4]) <= 2012:
                dob, dob_src = parsed, "nid date"
                break
    if dob:
        fields["dob"] = _field(dob, "found" if dob_src != "nid date" else "review", 0.9 if dob_src != "nid date" else 0.65, dob_src)

    # ------------------------------------------------------- identifiers
    nid, src = _label_value(lines, LABELS["nid"], max_len=40)
    nid_value = nz.normalize_nid(nid) if nid else ""
    if not nid_value:
        for line in lines:
            if re.search(r"(nid|national id|জাতীয় পরিচয়পত্র|এনআইডি)", line, re.I):
                match = NID_RE.search(nz.bn_to_en(line))
                if match:
                    nid_value, src = match.group(1), "nid pattern"
                    break
    if nid_value:
        fields["nid"] = _field(nid_value, "found", 0.9, src)
    elif nid:
        warnings.append("NID নম্বরটি ১০, ১৩ বা ১৭ সংখ্যার মনে হচ্ছে না — হাতে মিলিয়ে নিন।")

    birth_reg, src = _label_value(lines, LABELS["birthReg"], max_len=40)
    birth_reg_value = nz.normalize_nid(birth_reg) if birth_reg else ""
    if birth_reg_value and len(birth_reg_value) == 17:
        fields["birthReg"] = _field(birth_reg_value, "found", 0.9, src)

    passport, src = _label_value(lines, LABELS["passport"], max_len=30)
    passport_value = re.sub(r"[^A-Z0-9]", "", passport.upper())[-9:] if passport else ""
    if passport_value and len(passport_value) >= 6:
        fields["passport"] = _field(passport_value, "review", 0.7, src)

    phone, src = _label_value(lines, LABELS["phone"], max_len=40)
    phone_value = nz.normalize_mobile(phone) or (PHONE_RE.search(nz.bn_to_en(flat)).group(0) if PHONE_RE.search(nz.bn_to_en(flat)) else "")
    if phone_value:
        fields["phone"] = _field(nz.normalize_mobile(phone_value) or phone_value, "found" if src else "review", 0.9 if src else 0.6, src or "phone pattern")

    email, src = _label_value(lines, LABELS["email"], max_len=80)
    email_value = nz.normalize_email(email) or (EMAIL_RE.search(flat).group(0).lower() if EMAIL_RE.search(flat) else "")
    if email_value:
        fields["email"] = _field(email_value, "found" if src else "review", 0.9 if src else 0.6, src or "email pattern")

    gender, src = _label_value(lines, LABELS["gender"], max_len=20)
    gender_value = nz.normalize_gender(gender) if gender else ""
    if gender_value:
        fields["gender"] = _field(gender_value, "found", 0.9, src)

    # ------------------------------------------------------- education
    institution = _extract_institution(lines)
    board_raw, board_src = _label_value(lines, LABELS["sscBoard"], max_len=40)
    board_labeled = nz.normalize_board(board_raw) if board_raw else ""
    # Only trust a bare board name when the text really talks about a board,
    # otherwise an NID would "find" a board in an unrelated line of text.
    board = board_labeled or (nz.normalize_board(flat) if re.search(r"board|বোর্ড", flat, re.I) else "")
    gpa_raw, gpa_src = _label_value(lines, LABELS["sscResultOnly"], max_len=30)
    gpa = nz.normalize_gpa(gpa_raw) if gpa_raw else ""
    year_raw, year_src = _label_value(lines, LABELS["sscYear"], max_len=40)
    year = nz.normalize_year(year_raw) if year_raw else ""
    roll_raw, roll_src = _label_value(lines, LABELS["sscRoll"], max_len=30)
    roll = re.sub(r"\D", "", nz.bn_to_en(roll_raw))[:10] if roll_raw else ""
    group_raw, group_src = _label_value(lines, LABELS["sscGroup"], max_len=40)
    group = nz.group_of(group_raw) if group_raw else nz.group_of(flat)

    exam_map = {"ssc": "SSC", "hsc": "HSC", "graduate": "Graduation", "masters": "Masters"}
    prefix = {"ssc": "ssc", "hsc": "hsc", "graduate": "grad", "masters": "masters"}.get(level or "ssc", "ssc")

    if level and level in exam_map:
        exam_key = f"{prefix}Exam"
        fields[exam_key] = _field(exam_map[level], "review", 0.7, "document type")
    if board:
        fields[f"{prefix}Board" if prefix in ("ssc", "hsc") else "gradUniversity"] = _field(
            board, "found" if board_src else "review", 0.85 if board_src else 0.55, board_src or "board name"
        )
    if gpa:
        key = "gradResult" if prefix in ("grad", "masters") else f"{prefix}ResultOnly"
        fields[key] = _field(gpa, "found" if gpa_src else "review", 0.9 if gpa_src else 0.6, gpa_src or "gpa pattern")
    if year:
        key = "gradYear" if prefix in ("grad", "masters") else f"{prefix}Year"
        fields[key] = _field(year, "found" if year_src else "review", 0.85 if year_src else 0.55, year_src or "year pattern")
    if roll and prefix in ("ssc", "hsc"):
        fields[f"{prefix}Roll"] = _field(roll, "found" if roll_src else "review", 0.85 if roll_src else 0.55, roll_src or "roll pattern")
    if group and prefix in ("ssc", "hsc"):
        fields[f"{prefix}Group"] = _field(group, "found" if group_src else "review", 0.8 if group_src else 0.5, group_src or "group keyword")
    if institution:
        if prefix in ("grad", "masters"):
            fields.setdefault("gradUniversity", _field(institution, "review", 0.6, "institution label"))
        elif doc_type in {"nid", "birth_certificate"}:
            pass
        else:
            fields.setdefault("institutionNote", _field(institution, "review", 0.6, "institution label"))

    # -------------------------------------------------- labour / CV bits
    if doc_type in {"cv", "experience"}:
        designation, src = _label_value(lines, LABELS["expDesignation"], max_len=80)
        if designation:
            fields["expDesignation"] = _field(designation, "found", 0.85, src)
        organization, src = _label_value(lines, LABELS["expOrganization"], max_len=120)
        if organization:
            fields["expOrganization"] = _field(organization, "found", 0.8, src)

    # --------------------------------------------------------- warnings
    if not fields and not warnings:
        warnings.append("এই ডকুমেন্ট থেকে কোনো তথ্য পাওয়া যায়নি — টেক্সট পরিষ্কার কিনা দেখুন।")
    if doc_type == "other" and not level and not fields:
        warnings.append("ডকুমেন্টের ধরন শনাক্ত করা যায়নি।")

    return {
        "documentType": doc_type,
        "examLevel": level,
        "fields": fields,
        "warnings": warnings,
        "parserVersion": PARSER_VERSION,
        "textLength": len(flat),
    }


def merge_documents(results: List[Dict[str, object]], filenames: Optional[List[str]] = None) -> Dict[str, object]:
    """Combine per-document fields, marking disagreeing values as conflicts."""
    names = filenames or []
    merged: Dict[str, Dict[str, object]] = {}
    conflicts: Dict[str, List[Dict[str, str]]] = {}

    for index, result in enumerate(results):
        source_name = names[index] if index < len(names) else f"document-{index + 1}"
        for key, entry in (result.get("fields") or {}).items():
            value = str(entry.get("value") or "").strip()
            if not value:
                continue
            current = merged.get(key)
            if current is None:
                merged[key] = {**entry, "source": source_name}
                continue
            if str(current.get("value")).strip() == value:
                # Same value twice strengthens the confidence.
                current["confidence"] = min(0.99, float(current.get("confidence", 0.6)) + 0.05)
                continue

            seen = conflicts.setdefault(key, [{"value": str(current.get("value")), "source": str(current.get("source"))}])
            seen.append({"value": value, "source": source_name})
            if current.get("status") != "conflict":
                merged[key] = {
                    **current,
                    "status": "conflict",
                    "confidence": 0.4,
                    "source": f"{current.get('source')} / {source_name}",
                }

    warnings: List[str] = []
    for result in results:
        warnings.extend(result.get("warnings") or [])

    return {
        "fields": merged,
        "conflicts": conflicts,
        "warnings": sorted(set(warnings)),
        "documentTypes": [result.get("documentType") for result in results],
        "parserVersion": PARSER_VERSION,
    }
