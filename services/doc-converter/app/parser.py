from __future__ import annotations

import re
from typing import Any, Dict, List, Optional

from .normalizer import (
    bn_to_en_digits,
    clean_whitespace,
    normalize_board,
    normalize_date,
    normalize_mobile,
    normalize_year,
)

FIELD_LABELS: Dict[str, str] = {
    "name": "Full Name (English)",
    "nameBn": "নাম (বাংলা)",
    "fatherName": "Father's Name (English)",
    "fatherNameBn": "পিতার নাম (বাংলা)",
    "motherName": "Mother's Name (English)",
    "motherNameBn": "মাতার নাম (বাংলা)",
    "dob": "Date of Birth",
    "gender": "Gender",
    "nationality": "Nationality",
    "nid": "National ID (NID)",
    "birthReg": "Birth Registration No",
    "passport": "Passport No",
    "phone": "Mobile Number",
    "email": "Email Address",
    "district": "Present District",
    "presentVillage": "Present Village / House / Road",
    "presentUpazila": "Present Upazila / P.S.",
    "presentPostOffice": "Present Post Office",
    "presentPostCode": "Present Post Code",
    "permDistrict": "Permanent District",
    "permVillage": "Permanent Village / House / Road",
    "permUpazila": "Permanent Upazila / P.S.",
    "permPostOffice": "Permanent Post Office",
    "permPostCode": "Permanent Post Code",
    "sscExam": "SSC Examination",
    "sscBoard": "SSC Board",
    "sscRoll": "SSC Roll No",
    "sscReg": "SSC Registration No",
    "sscResultOnly": "SSC Result (GPA)",
    "sscGroup": "SSC Group",
    "sscYear": "SSC Passing Year",
    "hscExam": "HSC Examination",
    "hscBoard": "HSC Board",
    "hscRoll": "HSC Roll No",
    "hscReg": "HSC Registration No",
    "hscResultOnly": "HSC Result (GPA)",
    "hscGroup": "HSC Group",
    "hscYear": "HSC Passing Year",
    "gradExam": "Graduation Examination",
    "gradSubject": "Graduation Subject / Dept",
    "gradUniversity": "Graduation University / Institute",
    "gradResult": "Graduation Result (CGPA)",
    "gradYear": "Graduation Passing Year",
    "gradDuration": "Graduation Duration",
    "mastersExam": "Masters Examination",
    "mastersSubject": "Masters Subject / Dept",
    "mastersUniversity": "Masters University / Institute",
    "mastersResult": "Masters Result (CGPA)",
    "mastersYear": "Masters Passing Year",
    "expOrganization": "Experience Organization",
    "expDesignation": "Experience Designation",
    "expFrom": "Experience From Date",
    "expTo": "Experience To Date",
    "computerSkill": "Skills / Computer Skills",
}


def detect_document_category(text: str, hint: str = "") -> str:
    low = (text or "").lower()
    if any(k in low for k in ["national id", "nid no", "জাতীয় পরিচয়", "জাতীয় পরিচয়", "id no:", "blood group"]):
        return "nid"
    if any(k in low for k in ["birth registration", "জন্ম নিবন্ধন", "birth and death registration"]):
        return "birth_certificate"
    if any(k in low for k in ["master of", "m.sc", "m.a", "mba", "m.s.s", "masters", "স্নাতকোত্তর", "kamil"]):
        return "masters_certificate"
    if any(k in low for k in ["bachelor", "b.sc", "b.a", "bba", "b.s.s", "honours", "honors", "স্নাতক", "cgpa"]):
        return "graduation_certificate"
    if any(k in low for k in ["higher secondary", "h.s.c", "hsc", "alim", "উচ্চ মাধ্যমিক"]):
        return "hsc_certificate"
    if any(k in low for k in ["secondary school certificate", "s.s.c", "ssc", "dakhil", "মাধ্যমিক"]):
        return "ssc_certificate"
    if any(k in low for k in ["curriculum vitae", "resume", "career objective", "work experience", "skills"]):
        return "cv_resume"
    if any(k in low for k in ["experience certificate", "to whom it may concern", "served as", "অভিজ্ঞতা সনদ"]):
        return "experience_certificate"
    if hint:
        return hint
    return "other"


def _extract_after_labels(lines: List[str], patterns: List[str]) -> Optional[str]:
    for i, line in enumerate(lines):
        for pat in patterns:
            m = re.search(pat, line, flags=re.IGNORECASE)
            if m:
                val = clean_whitespace(m.group(1))
                # Strip trailing noise labels on the same line
                val = re.split(
                    r"\s{2,}|\s+(?:Father|Mother|Date of Birth|DOB|Roll|Reg|Board|Year|GPA|CGPA|পিতার|মাতার|জন্ম)\b",
                    val,
                    maxsplit=1,
                    flags=re.IGNORECASE,
                )[0].strip(" :-\t")
                if val:
                    return val
                # Check next line if label ended at EOL
                if i + 1 < len(lines) and lines[i + 1].strip():
                    nxt = clean_whitespace(lines[i + 1])
                    if len(nxt) <= 90 and ":" not in nxt[:25]:
                        return nxt
    return None


def _has_bangla(s: str) -> bool:
    return bool(re.search(r"[\u0980-\u09FF]", s or ""))


def _extract_gpa(text: str, max_scale: float = 5.0) -> Optional[str]:
    norm = bn_to_en_digits(text or "")
    for pat in [
        r"(?:CGPA|GPA|জিপিএ|সিজিপিএ)\s*[:=\-]?\s*(\d\.\d{1,2})(?:\s*/\s*(\d(?:\.\d+)?))?",
        r"(?:Grade Point Average|Result)\s*[:=\-]?\s*(\d\.\d{1,2})",
    ]:
        m = re.search(pat, norm, flags=re.IGNORECASE)
        if m:
            val = float(m.group(1))
            if 0.0 < val <= max_scale:
                return f"{val:.2f}"
    return None


def _extract_group(text: str) -> Optional[str]:
    m = re.search(
        r"\b(?:Group|গ্রুপ|বিভাগ)\s*[:=\-]?\s*(Science|Humanities|Business Studies|Commerce|Arts|বিজ্ঞান|মানবিক|ব্যবসায় শিক্ষা|ব্যবসায় শিক্ষা)\b",
        text or "",
        flags=re.IGNORECASE,
    )
    if m:
        g = m.group(1).strip()
        bn_map = {
            "বিজ্ঞান": "Science",
            "মানবিক": "Humanities",
            "ব্যবসায় শিক্ষা": "Business Studies",
            "ব্যবসায় শিক্ষা": "Business Studies",
        }
        return bn_map.get(g, g.title())
    return None


def parse_single_document(text: str, doc_type_hint: str = "", source_name: str = "") -> Dict[str, Any]:
    lines = [l.strip() for l in (text or "").splitlines() if l.strip()]
    doc_category = detect_document_category(text, doc_type_hint)
    fields: Dict[str, Dict[str, Any]] = {}

    def put(key: str, value: Optional[str], status: str = "extracted", warning: str = "") -> None:
        if value is None:
            return
        v = clean_whitespace(value)
        if not v:
            return
        fields[key] = {
            "key": key,
            "label": FIELD_LABELS.get(key, key),
            "value": v,
            "status": status,
            "source_doc": source_name,
            "source_category": doc_category,
            "warning": warning,
        }

    # --- Personal Names (EN / BN) ---
    name_en = _extract_after_labels(lines, [
        r"(?:Full Name|Candidate(?:'s)? Name|Student(?:'s)? Name|Name\s*\(English\)|Name)\s*[:\-]\s*(.+)$",
        r"This is to certify that\s+([A-Z][A-Za-z.\s]{2,60}?)(?:,|son|daughter|bearing|\s+passed)",
    ])
    if name_en and not _has_bangla(name_en):
        put("name", name_en)

    name_bn = _extract_after_labels(lines, [
        r"(?:নাম\s*\(বাংলা\)|আবেদনকারীর নাম|নাম)\s*[:\-]\s*(.+)$",
    ])
    if name_bn and _has_bangla(name_bn):
        put("nameBn", name_bn)

    father_raw = _extract_after_labels(lines, [
        r"(?:Father(?:'s)? Name|Father)\s*[:\-]\s*(.+)$",
        r"(?:পিতার নাম|পিতা)\s*[:\-]\s*(.+)$",
    ])
    if father_raw:
        put("fatherNameBn" if _has_bangla(father_raw) else "fatherName", father_raw)

    mother_raw = _extract_after_labels(lines, [
        r"(?:Mother(?:'s)? Name|Mother)\s*[:\-]\s*(.+)$",
        r"(?:মাতার নাম|মাতা)\s*[:\-]\s*(.+)$",
    ])
    if mother_raw:
        put("motherNameBn" if _has_bangla(mother_raw) else "motherName", mother_raw)

    # --- DOB ---
    dob_raw = _extract_after_labels(lines, [
        r"(?:Date of Birth|DOB|Birth Date|জন্ম তারিখ|জন্মতারিখ)\s*[:\-]\s*(.+)$",
    ])
    if dob_raw:
        norm_dob = normalize_date(dob_raw)
        if norm_dob:
            put("dob", norm_dob)
        else:
            put("dob", dob_raw, status="invalid_format", warning="Date could not be normalized to YYYY-MM-DD.")

    # --- IDs (NID, Birth Reg, Passport) ---
    nid_raw = _extract_after_labels(lines, [
        r"(?:NID No\.?|National ID(?:\s*No\.?)?|ID\s*No\.?|জাতীয় পরিচয়পত্র(?:\s*নং)?|এনআইডি)\s*[:\-]\s*([0-9০-৯\s-]{8,25})",
    ])
    if nid_raw:
        digits = re.sub(r"\D+", "", bn_to_en_digits(nid_raw))
        if len(digits) in (10, 13, 17):
            put("nid", digits)
        elif digits:
            put("nid", digits, status="needs_review", warning="NID number is usually 10, 13, or 17 digits.")

    breg_raw = _extract_after_labels(lines, [
        r"(?:Birth Registration(?:\s*No\.?)?|BRN|জন্ম নিবন্ধন(?:\s*নং)?)\s*[:\-]\s*([0-9০-৯\s-]{10,25})",
    ])
    if breg_raw:
        digits = re.sub(r"\D+", "", bn_to_en_digits(breg_raw))
        if digits:
            put("birthReg", digits, status="extracted" if len(digits) == 17 else "needs_review")

    passport_raw = _extract_after_labels(lines, [
        r"(?:Passport(?:\s*No\.?|\s*Number)?|পাসপোর্ট(?:\s*নং)?)\s*[:\-]\s*([A-Z0-9]{6,12})",
    ])
    if passport_raw:
        put("passport", passport_raw.upper())

    # --- Contact ---
    email_m = re.search(r"\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b", text or "")
    if email_m:
        put("email", email_m.group(1).lower())

    phone_m = re.search(r"(?:\+?88)?(01[3-9][0-9০-৯\s-]{8,11})", text or "")
    if phone_m:
        norm_phone = normalize_mobile(phone_m.group(0))
        if norm_phone:
            put("phone", norm_phone)

    # --- Gender / Nationality ---
    gender_m = re.search(r"\b(?:Gender|Sex|লিঙ্গ)\s*[:\-]?\s*(Male|Female|পুরুষ|নারী)\b", text or "", re.IGNORECASE)
    if gender_m:
        g = gender_m.group(1).lower()
        put("gender", "Male" if g in ("male", "পুরুষ") else "Female")

    if re.search(r"\bBangladeshi\b|বাংলাদেশি|বাংলাদেশী", text or "", re.IGNORECASE):
        put("nationality", "Bangladeshi")

    # --- Address (NID / CV) ---
    addr_raw = _extract_after_labels(lines, [
        r"(?:Address|Present Address|ঠিকানা|বর্তমান ঠিকানা)\s*[:\-]\s*(.+)$",
    ])
    if addr_raw:
        put("presentVillage", addr_raw, status="needs_review")
        pc_m = re.search(r"\b(\d{4})\b", bn_to_en_digits(addr_raw))
        if pc_m:
            put("presentPostCode", pc_m.group(1))

    perm_raw = _extract_after_labels(lines, [
        r"(?:Permanent Address|স্থায়ী ঠিকানা)\s*[:\-]\s*(.+)$",
    ])
    if perm_raw:
        put("permVillage", perm_raw, status="needs_review")

    dist_raw = _extract_after_labels(lines, [
        r"(?:District|Zilla|জেলা)\s*[:\-]\s*([A-Za-z\u0980-\u09FF\s]{2,40})",
    ])
    if dist_raw:
        put("district", dist_raw)

    # --- Educational Qualifications ---
    board_raw = _extract_after_labels(lines, [
        r"(?:Board\s*of\s*Intermediate\s*and\s*Secondary\s*Education\s*,?\s*|Board|বোর্ড)\s*[:\-]?\s*([A-Za-z\u0980-\u09FF]{3,30})",
    ])
    roll_raw = _extract_after_labels(lines, [
        r"(?:Roll(?:\s*No\.?)?|রোল(?:\s*নং)?)\s*[:\-]?\s*([0-9০-৯]{4,10})",
    ])
    reg_raw = _extract_after_labels(lines, [
        r"(?:Registration(?:\s*No\.?)?|Reg\.?\s*No\.?|রেজিস্ট্রেশন(?:\s*নং)?)\s*[:\-]?\s*([0-9০-৯]{6,14})",
    ])
    year_raw = _extract_after_labels(lines, [
        r"(?:Passing Year|Year of Passing|Year|পাসের সাল|সাল)\s*[:\-]?\s*([0-9০-৯]{4})",
    ])
    inst_raw = _extract_after_labels(lines, [
        r"(?:Institution|Institute|School|College|University|প্রতিষ্ঠান|বিদ্যালয়|কলেজ|বিশ্ববিদ্যালয়)\s*[:\-]\s*(.+)$",
    ])
    subj_raw = _extract_after_labels(lines, [
        r"(?:Subject|Department|Major|বিষয়|বিভাগ)\s*[:\-]\s*(.+)$",
    ])

    if doc_category == "ssc_certificate":
        put("sscExam", "Dakhil" if "dakhil" in (text or "").lower() else "S.S.C")
        if board_raw:
            put("sscBoard", normalize_board(board_raw))
        if roll_raw:
            put("sscRoll", bn_to_en_digits(roll_raw))
        if reg_raw:
            put("sscReg", bn_to_en_digits(reg_raw))
        gpa = _extract_gpa(text, max_scale=5.0)
        if gpa:
            put("sscResultOnly", f"GPA {gpa}")
        grp = _extract_group(text)
        if grp:
            put("sscGroup", grp)
        yr = normalize_year(year_raw or "")
        if yr:
            put("sscYear", yr)

    elif doc_category == "hsc_certificate":
        put("hscExam", "Alim" if "alim" in (text or "").lower() else "H.S.C")
        if board_raw:
            put("hscBoard", normalize_board(board_raw))
        if roll_raw:
            put("hscRoll", bn_to_en_digits(roll_raw))
        if reg_raw:
            put("hscReg", bn_to_en_digits(reg_raw))
        gpa = _extract_gpa(text, max_scale=5.0)
        if gpa:
            put("hscResultOnly", f"GPA {gpa}")
        grp = _extract_group(text)
        if grp:
            put("hscGroup", grp)
        yr = normalize_year(year_raw or "")
        if yr:
            put("hscYear", yr)

    elif doc_category == "graduation_certificate":
        deg_m = re.search(r"\b(B\.?Sc\.?|B\.?A\.?|B\.?B\.?A\.?|B\.?S\.?S\.?|Honours|Bachelor(?:\s+of\s+[A-Za-z\s]+)?)\b", text or "", re.IGNORECASE)
        if deg_m:
            put("gradExam", clean_whitespace(deg_m.group(1)))
        if subj_raw:
            put("gradSubject", subj_raw)
        if inst_raw:
            put("gradUniversity", inst_raw)
        cgpa = _extract_gpa(text, max_scale=4.0)
        if cgpa:
            put("gradResult", f"CGPA {cgpa}")
        yr = normalize_year(year_raw or "")
        if yr:
            put("gradYear", yr)

    elif doc_category == "masters_certificate":
        deg_m = re.search(r"\b(M\.?Sc\.?|M\.?A\.?|M\.?B\.?A\.?|M\.?S\.?S\.?|Master(?:'s|\s+of\s+[A-Za-z\s]+)?|Kamil)\b", text or "", re.IGNORECASE)
        if deg_m:
            put("mastersExam", clean_whitespace(deg_m.group(1)))
        if subj_raw:
            put("mastersSubject", subj_raw)
        if inst_raw:
            put("mastersUniversity", inst_raw)
        cgpa = _extract_gpa(text, max_scale=4.0)
        if cgpa:
            put("mastersResult", f"CGPA {cgpa}")
        yr = normalize_year(year_raw or "")
        if yr:
            put("mastersYear", yr)

    elif doc_category in ("cv_resume", "experience_certificate"):
        org_raw = _extract_after_labels(lines, [
            r"(?:Organization|Company|Employer|প্রতিষ্ঠান)\s*[:\-]\s*(.+)$",
        ])
        desig_raw = _extract_after_labels(lines, [
            r"(?:Designation|Position|Job Title|Role|পদবি)\s*[:\-]\s*(.+)$",
        ])
        skills_raw = _extract_after_labels(lines, [
            r"(?:Skills|Technical Skills|Computer Skills|দক্ষতা)\s*[:\-]\s*(.+)$",
        ])
        if org_raw:
            put("expOrganization", org_raw, status="needs_review")
        if desig_raw:
            put("expDesignation", desig_raw, status="needs_review")
        if skills_raw:
            put("computerSkill", skills_raw, status="needs_review")

    return {
        "document_category": doc_category,
        "fields": fields,
    }


def merge_extracted_documents(parsed_docs: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Merge field extractions across uploaded documents and flag conflicts."""
    merged: Dict[str, Dict[str, Any]] = {}
    conflicts: List[Dict[str, Any]] = []

    for doc in parsed_docs:
        for key, item in (doc.get("fields") or {}).items():
            if key not in merged:
                merged[key] = dict(item)
            else:
                existing = merged[key]
                if existing["value"].lower() != item["value"].lower():
                    existing["status"] = "conflict"
                    existing["warning"] = f"Conflicting values found across documents: '{existing['value']}' vs '{item['value']}'."
                    conflicts.append({
                        "key": key,
                        "values": [existing["value"], item["value"]],
                    })

    return {
        "fields": merged,
        "conflicts": conflicts,
    }
