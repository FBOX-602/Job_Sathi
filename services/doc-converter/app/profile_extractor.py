from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Tuple

from .document_processor import PageText
from .normalizer import (
    bn_to_en_digits,
    clean_whitespace,
    normalize_board,
    normalize_date,
    normalize_mobile,
    normalize_year,
)

# Canonical labels matching public.profile_upload_data columns
FIELD_LABELS: Dict[str, str] = {
    "full_name": "Full Name (English)",
    "full_name_bn": "নাম (বাংলা)",
    "father_name_en": "Father's Name (English)",
    "father_name_bn": "পিতার নাম (বাংলা)",
    "mother_name_en": "Mother's Name (English)",
    "mother_name_bn": "মাতার নাম (বাংলা)",
    "date_of_birth": "Date of Birth",
    "nationality": "Nationality",
    "religion": "Religion",
    "gender": "Gender",
    "nid_number": "National ID (NID)",
    "birth_registration_number": "Birth Registration No",
    "passport_number": "Passport Number",
    "marital_status": "Marital Status",
    "spouse_name": "Spouse Name",
    "mobile_number": "Mobile Number",
    "alternative_mobile_number": "Alternative Mobile Number",
    "email": "Email Address",
    "blood_group": "Blood Group",
    "occupation": "Occupation",
    "departmental_status": "Departmental Status",
    # Present Address
    "present_care_of": "Present Care Of",
    "present_district": "Present District",
    "present_house_road": "Present House / Road",
    "present_village": "Present Village / Area",
    "present_upazila": "Present Upazila / P.S.",
    "present_post_office": "Present Post Office",
    "present_post_code": "Present Post Code",
    # Permanent Address
    "permanent_care_of": "Permanent Care Of",
    "permanent_district": "Permanent District",
    "permanent_house_road": "Permanent House / Road",
    "permanent_village": "Permanent Village / Area",
    "permanent_upazila": "Permanent Upazila / P.S.",
    "permanent_post_office": "Permanent Post Office",
    "permanent_post_code": "Permanent Post Code",
    # SSC
    "ssc_examination": "SSC Examination",
    "ssc_board": "SSC Board",
    "ssc_roll_number": "SSC Roll Number",
    "ssc_result": "SSC Result (GPA)",
    "ssc_group_subject": "SSC Group / Subject",
    "ssc_passing_year": "SSC Passing Year",
    # HSC
    "hsc_examination": "HSC Examination",
    "hsc_board": "HSC Board",
    "hsc_roll_number": "HSC Roll Number",
    "hsc_result": "HSC Result (GPA)",
    "hsc_group_subject": "HSC Group / Subject",
    "hsc_passing_year": "HSC Passing Year",
    # Graduation
    "graduation_examination": "Graduation Examination",
    "graduation_subject_degree": "Graduation Subject / Degree",
    "graduation_university": "Graduation University / Institute",
    "graduation_result": "Graduation Result (CGPA)",
    "graduation_passing_year": "Graduation Passing Year",
    "graduation_course_duration": "Graduation Course Duration",
    # Masters
    "masters_examination": "Masters Examination",
    "masters_subject_degree": "Masters Subject / Degree",
    "masters_university": "Masters University / Institute",
    "masters_result": "Masters Result (CGPA)",
    "masters_passing_year": "Masters Passing Year",
    "masters_course_duration": "Masters Course Duration",
    # Skills
    "computer_technical_skills": "Computer / Technical Skills",
    "professional_skills": "Professional Skills",
    "other_skills": "Other Skills",
    "additional_qualifications": "Additional Qualifications",
}


def detect_document_category(text: str, hint: str = "") -> str:
    low = (text or "").lower()
    if any(k in low for k in ["national id", "nid no", "জাতীয় পরিচয়", "জাতীয় পরিচয়", "id no:"]):
        return "nid"
    if any(k in low for k in ["birth registration", "জন্ম নিবন্ধন", "birth and death registration"]):
        return "birth_certificate"
    if any(k in low for k in ["master of", "m.sc", "m.a", "mba", "m.s.s", "masters", "স্নাতকোত্তর", "kamil"]):
        return "masters_certificate"
    if any(k in low for k in ["bachelor", "b.sc", "b.a", "bba", "b.s.s", "honours", "honors", "স্নাতক"]):
        return "graduation_certificate"
    if any(k in low for k in ["higher secondary", "h.s.c", "hsc", "alim", "উচ্চ মাধ্যমিক"]):
        return "hsc_certificate"
    if any(k in low for k in ["secondary school certificate", "s.s.c", "ssc", "dakhil", "মাধ্যমিক"]):
        return "ssc_certificate"
    if any(k in low for k in ["curriculum vitae", "resume", "career objective", "work experience", "employment history"]):
        return "cv_resume"
    if any(k in low for k in ["experience certificate", "to whom it may concern", "served as", "অভিজ্ঞতা সনদ"]):
        return "experience_certificate"
    if hint:
        return hint
    return "other"


def _strip_md_table(line: str) -> str:
    """Turn markdown table rows like '| Name: | Md Rahim |' into 'Name: Md Rahim'."""
    s = line.strip()
    if s.startswith("|") and s.endswith("|"):
        cells = [c.strip() for c in s.strip("|").split("|")]
        cells = [c for c in cells if c and not re.fullmatch(r"[-: ]+", c)]
        if len(cells) >= 2:
            left = cells[0].rstrip(":").strip()
            right = " ".join(cells[1:]).strip()
            return f"{left}: {right}"
        if len(cells) == 1:
            return cells[0]
    return s


def _make_field(
    key: str,
    value: str,
    source_document: str,
    source_page: int,
    original_text: str,
    validation_status: str = "valid",
    warning: str = "",
) -> Dict[str, Any]:
    return {
        "key": key,
        "label": FIELD_LABELS.get(key, key),
        "value": clean_whitespace(value),
        "source_document": source_document,
        "source_page": source_page,
        "original_text": clean_whitespace(original_text)[:300],
        "validation_status": validation_status,
        "warning": warning,
    }


def _find_labeled_value(
    lines: List[str],
    patterns: List[str],
) -> Optional[Tuple[str, str]]:
    """Return (extracted_value, original_line) matching label patterns (same-line or next-line)."""
    for i, raw_line in enumerate(lines):
        line = _strip_md_table(raw_line)
        if not line:
            continue
        for pat in patterns:
            m = re.search(pat, line, flags=re.IGNORECASE)
            if m:
                val = clean_whitespace(m.group(1) if m.lastindex else "")
                val = re.sub(r"^[:\-–—=|]+\s*", "", val).strip()
                if val and len(val) <= 220:
                    return val, raw_line
                # Support label on one line, value on next non-empty line
                for j in range(i + 1, min(i + 3, len(lines))):
                    nxt = _strip_md_table(lines[j])
                    if nxt and not re.match(r"^(name|father|mother|date|nid|roll|board|gpa|cgpa|email|mobile|phone|address)\b", nxt, re.I):
                        if ":" not in nxt or nxt.startswith("http"):
                            return clean_whitespace(nxt)[:220], f"{raw_line} | {lines[j]}"
    return None


def _has_bengali(text: str) -> bool:
    return bool(re.search(r"[\u0980-\u09FF]", text or ""))


def _extract_gpa(text: str) -> Optional[str]:
    s = bn_to_en_digits(text or "")
    m = re.search(r"(?:CGPA|GPA|জিপিএ|সিজিপিএ)\s*[:\-=]?\s*([1-5]\.\d{1,2})(?:\s*(?:/|out of)\s*([45](?:\.00)?))?", s, re.I)
    if m:
        score = m.group(1)
        scale = m.group(2)
        if scale:
            return f"{score} / {scale}"
        return score
    return None


def _extract_work_experiences_from_text(text: str) -> List[Dict[str, Any]]:
    """Extract multiple work experience blocks from CV / experience certificate text."""
    experiences: List[Dict[str, Any]] = []
    if not text:
        return experiences

    lines = [_strip_md_table(ln) for ln in text.split("\n")]
    # Locate experience section start
    exp_header_re = re.compile(
        r"^(?:#{1,4}\s*)?(?:work\s+experience|professional\s+experience|employment\s+history|job\s+experience|experience|চাকরির\s+অভিজ্ঞতা|কর্মঅভিজ্ঞতা|অভিজ্ঞতা)\s*:?$",
        re.I,
    )
    stop_header_re = re.compile(
        r"^(?:#{1,4}\s*)?(?:education|academic|skills|technical\s+skills|computer\s+skills|references|declaration|languages|personal\s+(?:details|information)|শিক্ষাগত|দক্ষতা)\s*:?$",
        re.I,
    )

    in_exp = False
    section_lines: List[str] = []
    for ln in lines:
        s = ln.strip()
        if not s:
            if in_exp:
                section_lines.append("")
            continue
        if exp_header_re.match(s):
            in_exp = True
            continue
        if in_exp and stop_header_re.match(s):
            break
        if in_exp:
            section_lines.append(s)

    # Parse structured Organization / Designation blocks inside the section or whole doc
    target_lines = section_lines if section_lines else lines
    current: Dict[str, Any] = {}

    def _flush() -> None:
        nonlocal current
        if current.get("organization_name") or current.get("designation_rank"):
            experiences.append({
                "employed_on": clean_whitespace(current.get("employed_on", "")),
                "organization_name": clean_whitespace(current.get("organization_name", "")),
                "designation_rank": clean_whitespace(current.get("designation_rank", "")),
                "office_address": clean_whitespace(current.get("office_address", "")),
                "from_date": current.get("from_date"),
                "to_date": current.get("to_date"),
                "is_currently_working": bool(current.get("is_currently_working", False)),
                "job_description": clean_whitespace(current.get("job_description", "")),
                "responsibilities": clean_whitespace(current.get("responsibilities", "")),
                "achievements": clean_whitespace(current.get("achievements", "")),
            })
        current = {}

    for s in target_lines:
        if not s:
            continue
        m_org = re.match(r"^(?:organization|company|employer|institution|প্রতিষ্ঠান|অফিস)\s*[:\-]\s*(.+)$", s, re.I)
        if m_org:
            if current.get("organization_name"):
                _flush()
            current["organization_name"] = m_org.group(1).strip()
            continue
        m_des = re.match(r"^(?:designation|position|post|role|job\s+title|পদবি|পদ)\s*[:\-]\s*(.+)$", s, re.I)
        if m_des:
            if current.get("designation_rank") and not current.get("organization_name"):
                _flush()
            current["designation_rank"] = m_des.group(1).strip()
            continue
        m_emp = re.match(r"^(?:employed\s+on|employment\s+type|job\s+type)\s*[:\-]\s*(.+)$", s, re.I)
        if m_emp:
            current["employed_on"] = m_emp.group(1).strip()
            continue
        m_addr = re.match(r"^(?:office\s+address|location|work\s+location)\s*[:\-]\s*(.+)$", s, re.I)
        if m_addr:
            current["office_address"] = m_addr.group(1).strip()
            continue
        m_from = re.match(r"^(?:from\s+date|from|start\s+date|joined)\s*[:\-]\s*(.+)$", s, re.I)
        if m_from:
            current["from_date"] = normalize_date(m_from.group(1))
            continue
        m_to = re.match(r"^(?:to\s+date|to|end\s+date|until)\s*[:\-]\s*(.+)$", s, re.I)
        if m_to:
            val = m_to.group(1).strip()
            if re.search(r"present|current|continuing|running|বর্তমান", val, re.I):
                current["is_currently_working"] = True
                current["to_date"] = None
            else:
                current["to_date"] = normalize_date(val)
            continue
        m_dur = re.match(r"^(?:duration|period|সময়কাল|সময়কাল)\s*[:\-]\s*(.+)$", s, re.I)
        if m_dur:
            parts = re.split(r"\s+(?:to|–|—|-)\s+", m_dur.group(1).strip(), maxsplit=1)
            if len(parts) >= 1:
                current["from_date"] = normalize_date(parts[0])
            if len(parts) >= 2:
                if re.search(r"present|current|continuing|running|বর্তমান", parts[1], re.I):
                    current["is_currently_working"] = True
                    current["to_date"] = None
                else:
                    current["to_date"] = normalize_date(parts[1])
            continue
        m_desc = re.match(r"^(?:job\s+description|description|responsibilities|duties|দায়িত্ব|দায়িত্ব)\s*[:\-]\s*(.+)$", s, re.I)
        if m_desc:
            key = "responsibilities" if "responsib" in s.lower() or "দায়িত্ব" in s or "দায়িত্ব" in s else "job_description"
            current[key] = (current.get(key, "") + " " + m_desc.group(1).strip()).strip()
            continue

    _flush()

    # Deduplicate by (org, designation, from_date)
    seen = set()
    unique: List[Dict[str, Any]] = []
    for exp in experiences:
        sig = (
            exp.get("organization_name", "").lower(),
            exp.get("designation_rank", "").lower(),
            exp.get("from_date") or "",
        )
        if sig in seen or (not sig[0] and not sig[1]):
            continue
        seen.add(sig)
        unique.append(exp)
    return unique


def extract_fields_from_pages(
    pages: List[PageText],
    source_name: str,
    doc_type_hint: str = "",
) -> Dict[str, Any]:
    full_text = "\n\n".join(p.normalized_text or p.raw_text for p in pages)
    category = detect_document_category(full_text, hint=doc_type_hint)
    fields: Dict[str, Dict[str, Any]] = {}

    def put(key: str, value: str, page_num: int, orig: str, status: str = "valid", warning: str = "") -> None:
        cleaned = clean_whitespace(value)
        if not cleaned:
            return
        if key in fields and fields[key]["value"]:
            return
        fields[key] = _make_field(key, cleaned, source_name, page_num, orig, status, warning)

    for page in pages:
        pnum = page.page_number
        text = page.normalized_text or page.raw_text or ""
        if not text:
            continue
        lines = [ln.strip() for ln in text.split("\n") if ln.strip()]
        low = text.lower()

        # --- Personal Information ---
        name_en = _find_labeled_value(lines, [
            r"^(?:applicant(?:'s)?\s+name|full\s+name|candidate(?:'s)?\s+name|name\s*\(english\)|name)\s*[:\-]\s*(.+)$",
            r"^(?:this is to certify that)\s+([A-Z][A-Za-z.\s'-]{2,60}?)(?:\s*,|\s+son\b|\s+daughter\b|\s+bearing\b)",
        ])
        if name_en:
            val, orig = name_en
            val = re.sub(r"\s+(?:father|mother|son|daughter).*$", "", val, flags=re.I).strip(" ,.")
            if _has_bengali(val):
                put("full_name_bn", val, pnum, orig)
            else:
                put("full_name", val, pnum, orig)

        name_bn = _find_labeled_value(lines, [
            r"^(?:নাম\s*\(বাংলা\)|আবেদনকারীর\s+নাম|পূর্ণ\s+নাম|নাম)\s*[:\-]\s*(.+)$",
        ])
        if name_bn:
            put("full_name_bn", name_bn[0], pnum, name_bn[1])

        father = _find_labeled_value(lines, [
            r"^(?:father(?:'s)?\s+name(?:\s*\(english\))?|son\s+of|daughter\s+of|s/o|d/o|f/n)\s*[:\-]?\s*(.+)$",
        ])
        if father:
            val, orig = father
            val = re.sub(r"\s+(?:and|mother|মাতা).*$", "", val, flags=re.I).strip(" ,.")
            if _has_bengali(val):
                put("father_name_bn", val, pnum, orig)
            else:
                put("father_name_en", val, pnum, orig)

        father_bn = _find_labeled_value(lines, [
            r"^(?:পিতার\s+নাম|বাবার\s+নাম|পিতা)\s*[:\-]\s*(.+)$",
        ])
        if father_bn:
            put("father_name_bn", father_bn[0], pnum, father_bn[1])

        mother = _find_labeled_value(lines, [
            r"^(?:mother(?:'s)?\s+name(?:\s*\(english\))?|m/n)\s*[:\-]?\s*(.+)$",
        ])
        if mother:
            val, orig = mother
            val = re.sub(r"\s+(?:of|village|address|date).*$", "", val, flags=re.I).strip(" ,.")
            if _has_bengali(val):
                put("mother_name_bn", val, pnum, orig)
            else:
                put("mother_name_en", val, pnum, orig)

        mother_bn = _find_labeled_value(lines, [
            r"^(?:মাতার\s+নাম|মায়ের\s+নাম|মায়ের\s+নাম|মাতা)\s*[:\-]\s*(.+)$",
        ])
        if mother_bn:
            put("mother_name_bn", mother_bn[0], pnum, mother_bn[1])

        dob_raw = _find_labeled_value(lines, [
            r"(?:date\s+of\s+birth|d\.o\.b|dob|জন্ম\s*তারিখ)\s*[:\-]?\s*(.+)$",
        ])
        if dob_raw:
            iso = normalize_date(dob_raw[0])
            if iso:
                put("date_of_birth", iso, pnum, dob_raw[1])
            else:
                put("date_of_birth", dob_raw[0], pnum, dob_raw[1], "invalid_format", "Use YYYY-MM-DD format")

        nid_raw = _find_labeled_value(lines, [
            r"(?:national\s+id(?:\s+no|\s+number)?|nid(?:\s+no|\s+number)?|id\s+no|জাতীয়\s+পরিচয়পত্র\s*নম্বর|জাতীয়\s+পরিচয়পত্র\s*নম্বর|এনআইডি)\s*[:\-]?\s*([0-9০-৯\s\-]+)$",
        ])
        if nid_raw:
            digits = re.sub(r"\D+", "", bn_to_en_digits(nid_raw[0]))
            if len(digits) in (10, 13, 17):
                put("nid_number", digits, pnum, nid_raw[1])
            elif len(digits) >= 8:
                put("nid_number", digits, pnum, nid_raw[1], "needs_review", "Verify NID digit length (10, 13, or 17)")

        brn_raw = _find_labeled_value(lines, [
            r"(?:birth\s+reg(?:istration)?(?:\s+no|\s+number)?|জন্ম\s+নিবন্ধন\s*(?:নম্বর|নং)?)\s*[:\-]?\s*([0-9০-৯\s\-]+)$",
        ])
        if brn_raw:
            digits = re.sub(r"\D+", "", bn_to_en_digits(brn_raw[0]))
            if len(digits) >= 10:
                put("birth_registration_number", digits, pnum, brn_raw[1])

        passport_raw = _find_labeled_value(lines, [
            r"(?:passport(?:\s+no|\s+number)?|পাসপোর্ট(?:\s+নম্বর|\s+নং)?)\s*[:\-]?\s*([A-Za-z0-9\-]+)",
        ])
        if passport_raw:
            put("passport_number", passport_raw[0].upper(), pnum, passport_raw[1])

        gender_raw = _find_labeled_value(lines, [r"^(?:gender|sex|লিঙ্গ)\s*[:\-]\s*(.+)$"])
        if gender_raw:
            g = gender_raw[0].lower()
            if "female" in g or "নারী" in g or "মহিলা" in g:
                put("gender", "Female", pnum, gender_raw[1])
            elif "male" in g or "পুরুষ" in g:
                put("gender", "Male", pnum, gender_raw[1])
            else:
                put("gender", gender_raw[0], pnum, gender_raw[1], "needs_review")

        religion_raw = _find_labeled_value(lines, [r"^(?:religion|ধর্ম)\s*[:\-]\s*(.+)$"])
        if religion_raw:
            r_low = religion_raw[0].lower()
            if "islam" in r_low or "ইসলাম" in r_low or "muslim" in r_low:
                put("religion", "Islam", pnum, religion_raw[1])
            elif "hindu" in r_low or "হিন্দু" in r_low:
                put("religion", "Hinduism", pnum, religion_raw[1])
            elif "christ" in r_low or "খ্রিস্টান" in r_low:
                put("religion", "Christianity", pnum, religion_raw[1])
            elif "buddh" in r_low or "বৌদ্ধ" in r_low:
                put("religion", "Buddhism", pnum, religion_raw[1])
            else:
                put("religion", religion_raw[0], pnum, religion_raw[1])

        marital_raw = _find_labeled_value(lines, [r"^(?:marital\s+status|বৈবাহিক\s+অবস্থা)\s*[:\-]\s*(.+)$"])
        if marital_raw:
            m_low = marital_raw[0].lower()
            if "unmarried" in m_low or "single" in m_low or "অবিবাহিত" in m_low:
                put("marital_status", "Single", pnum, marital_raw[1])
            elif "married" in m_low or "বিবাহিত" in m_low:
                put("marital_status", "Married", pnum, marital_raw[1])
            else:
                put("marital_status", marital_raw[0], pnum, marital_raw[1])

        spouse_raw = _find_labeled_value(lines, [r"^(?:spouse(?:'s)?\s+name|husband(?:'s)?\s+name|wife(?:'s)?\s+name|স্বামী/স্ত্রীর\s+নাম)\s*[:\-]\s*(.+)$"])
        if spouse_raw:
            put("spouse_name", spouse_raw[0], pnum, spouse_raw[1])

        blood_raw = _find_labeled_value(lines, [r"(?:blood\s+group|রক্তের\s+গ্রুপ)\s*[:\-]?\s*([ABOab]{1,2}\s*[+-])"])
        if blood_raw:
            put("blood_group", blood_raw[0].replace(" ", "").upper(), pnum, blood_raw[1])

        nat_raw = _find_labeled_value(lines, [r"^(?:nationality|জাতীয়তা|জাতীয়তা)\s*[:\-]\s*(.+)$"])
        if nat_raw:
            put("nationality", nat_raw[0], pnum, nat_raw[1])

        occ_raw = _find_labeled_value(lines, [r"^(?:occupation|profession|পেশা)\s*[:\-]\s*(.+)$"])
        if occ_raw:
            put("occupation", occ_raw[0], pnum, occ_raw[1])

        # Mobile & Email
        phone_m = re.search(r"(?:\+?88)?\s*01[3-9]\d{8}", bn_to_en_digits(text))
        if phone_m:
            mob = normalize_mobile(phone_m.group(0))
            if mob:
                put("mobile_number", mob, pnum, phone_m.group(0))

        email_m = re.search(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}", text)
        if email_m:
            put("email", email_m.group(0).lower(), pnum, email_m.group(0))

        # --- Addresses ---
        present_dist = _find_labeled_value(lines, [
            r"^(?:present\s+district|district|জেলা)\s*[:\-]\s*(.+)$",
        ])
        if present_dist:
            put("present_district", present_dist[0], pnum, present_dist[1])

        present_vill = _find_labeled_value(lines, [
            r"^(?:present\s+address|address|village\s*/?\s*road|village|বাসা/গ্রাম|গ্রাম|ঠিকানা)\s*[:\-]\s*(.+)$",
        ])
        if present_vill:
            put("present_village", present_vill[0], pnum, present_vill[1])

        present_upz = _find_labeled_value(lines, [
            r"^(?:present\s+upazila|upazila(?:\s*/\s*p\.?s\.?)?|thana|উপজেলা|থানা)\s*[:\-]\s*(.+)$",
        ])
        if present_upz:
            put("present_upazila", present_upz[0], pnum, present_upz[1])

        present_po = _find_labeled_value(lines, [
            r"^(?:present\s+post\s+office|post\s+office|p\.?o\.?|ডাকঘর)\s*[:\-]\s*(.+)$",
        ])
        if present_po:
            put("present_post_office", present_po[0], pnum, present_po[1])

        present_pc = _find_labeled_value(lines, [
            r"^(?:present\s+post\s+code|post\s+code|postal\s+code|পোস্ট\s+কোড)\s*[:\-]\s*([0-9০-৯]{4})$",
        ])
        if present_pc:
            put("present_post_code", bn_to_en_digits(present_pc[0]), pnum, present_pc[1])

        perm_dist = _find_labeled_value(lines, [
            r"^(?:permanent\s+district|স্থায়ী\s+জেলা|স্থায়ী\s+জেলা)\s*[:\-]\s*(.+)$",
        ])
        if perm_dist:
            put("permanent_district", perm_dist[0], pnum, perm_dist[1])

        perm_vill = _find_labeled_value(lines, [
            r"^(?:permanent\s+address|permanent\s+village|স্থায়ী\s+ঠিকানা|স্থায়ী\s+ঠিকানা)\s*[:\-]\s*(.+)$",
        ])
        if perm_vill:
            put("permanent_village", perm_vill[0], pnum, perm_vill[1])

        perm_upz = _find_labeled_value(lines, [
            r"^(?:permanent\s+upazila|স্থায়ী\s+উপজেলা|স্থায়ী\s+উপজেলা)\s*[:\-]\s*(.+)$",
        ])
        if perm_upz:
            put("permanent_upazila", perm_upz[0], pnum, perm_upz[1])

        perm_po = _find_labeled_value(lines, [
            r"^(?:permanent\s+post\s+office|স্থায়ী\s+ডাকঘর|স্থায়ী\s+ডাকঘর)\s*[:\-]\s*(.+)$",
        ])
        if perm_po:
            put("permanent_post_office", perm_po[0], pnum, perm_po[1])

        perm_pc = _find_labeled_value(lines, [
            r"^(?:permanent\s+post\s+code|স্থায়ী\s+পোস্ট\s+কোড|স্থায়ী\s+পোস্ট\s+কোড)\s*[:\-]\s*([0-9০-৯]{4})$",
        ])
        if perm_pc:
            put("permanent_post_code", bn_to_en_digits(perm_pc[0]), pnum, perm_pc[1])

        # --- Education (SSC / HSC / Graduation / Masters) ---
        is_ssc = category == "ssc_certificate" or ("ssc" in low or "s.s.c" in low or "secondary school" in low or "dakhil" in low or "এসএসসি" in low)
        is_hsc = category == "hsc_certificate" or ("hsc" in low or "h.s.c" in low or "higher secondary" in low or "alim" in low or "এইচএসসি" in low)
        is_grad = category == "graduation_certificate" or ("bachelor" in low or "honours" in low or "b.sc" in low or "b.a" in low or "bba" in low or "স্নাতক" in low)
        is_masters = category == "masters_certificate" or ("master" in low or "m.sc" in low or "m.a" in low or "mba" in low or "স্নাতকোত্তর" in low)

        board_raw = _find_labeled_value(lines, [r"^(?:board|education\s+board|বোর্ড)\s*[:\-]\s*(.+)$"])
        roll_raw = _find_labeled_value(lines, [r"^(?:roll(?:\s+no|\s+number)?|রোল(?:\s+নম্বর|\s+নং)?)\s*[:\-]?\s*([0-9০-৯]+)$"])
        group_raw = _find_labeled_value(lines, [r"^(?:group|subject\s*/\s*group|বিভাগ|গ্রুপ)\s*[:\-]\s*(.+)$"])
        year_raw = _find_labeled_value(lines, [r"^(?:passing\s+year|year\s+of\s+passing|year|পাসের\s+সন|পাসের\s+বছর)\s*[:\-]?\s*([0-9০-৯]{4})$"])
        gpa_val = _extract_gpa(text)

        if is_ssc:
            put("ssc_examination", "S.S.C", pnum, "SSC detected")
            if board_raw:
                put("ssc_board", normalize_board(board_raw[0]), pnum, board_raw[1])
            if roll_raw:
                put("ssc_roll_number", bn_to_en_digits(roll_raw[0]), pnum, roll_raw[1])
            if group_raw:
                put("ssc_group_subject", group_raw[0], pnum, group_raw[1])
            if year_raw:
                yr = normalize_year(year_raw[0])
                if yr:
                    put("ssc_passing_year", yr, pnum, year_raw[1])
            if gpa_val:
                put("ssc_result", f"GPA {gpa_val}" if not gpa_val.upper().startswith("GPA") else gpa_val, pnum, gpa_val)

        if is_hsc and not (is_ssc and category == "ssc_certificate"):
            put("hsc_examination", "H.S.C", pnum, "HSC detected")
            if board_raw and "ssc_board" not in fields:
                put("hsc_board", normalize_board(board_raw[0]), pnum, board_raw[1])
            if roll_raw and "ssc_roll_number" not in fields:
                put("hsc_roll_number", bn_to_en_digits(roll_raw[0]), pnum, roll_raw[1])
            if group_raw and "ssc_group_subject" not in fields:
                put("hsc_group_subject", group_raw[0], pnum, group_raw[1])
            if year_raw and "ssc_passing_year" not in fields:
                yr = normalize_year(year_raw[0])
                if yr:
                    put("hsc_passing_year", yr, pnum, year_raw[1])
            if gpa_val and "ssc_result" not in fields:
                put("hsc_result", f"GPA {gpa_val}" if not gpa_val.upper().startswith("GPA") else gpa_val, pnum, gpa_val)

        uni_raw = _find_labeled_value(lines, [r"^(?:university|institute|college|বিশ্ববিদ্যালয়|বিশ্ববিদ্যালয়|প্রতিষ্ঠান)\s*[:\-]\s*(.+)$"])
        subj_raw = _find_labeled_value(lines, [r"^(?:subject|degree|major|department|বিষয়|বিষয়)\s*[:\-]\s*(.+)$"])
        if is_grad:
            if subj_raw:
                put("graduation_subject_degree", subj_raw[0], pnum, subj_raw[1])
            if uni_raw:
                put("graduation_university", uni_raw[0], pnum, uni_raw[1])
            if year_raw and not is_ssc and not is_hsc:
                yr = normalize_year(year_raw[0])
                if yr:
                    put("graduation_passing_year", yr, pnum, year_raw[1])
            if gpa_val and not is_ssc and not is_hsc:
                put("graduation_result", f"CGPA {gpa_val}", pnum, gpa_val)

        if is_masters:
            if subj_raw:
                put("masters_subject_degree", subj_raw[0], pnum, subj_raw[1])
            if uni_raw:
                put("masters_university", uni_raw[0], pnum, uni_raw[1])
            if year_raw and category == "masters_certificate":
                yr = normalize_year(year_raw[0])
                if yr:
                    put("masters_passing_year", yr, pnum, year_raw[1])
            if gpa_val and category == "masters_certificate":
                put("masters_result", f"CGPA {gpa_val}", pnum, gpa_val)

        # --- Skills ---
        comp_skills = _find_labeled_value(lines, [
            r"^(?:computer\s+skills?|technical\s+skills?|it\s+skills?|কম্পিউটার\s+দক্ষতা)\s*[:\-]\s*(.+)$",
        ])
        if comp_skills:
            put("computer_technical_skills", comp_skills[0], pnum, comp_skills[1])

        prof_skills = _find_labeled_value(lines, [
            r"^(?:professional\s+skills?|core\s+skills?|skills?)\s*[:\-]\s*(.+)$",
        ])
        if prof_skills:
            put("professional_skills", prof_skills[0], pnum, prof_skills[1])

    work_experiences = _extract_work_experiences_from_text(full_text)

    return {
        "document_category": category,
        "fields": fields,
        "work_experiences": work_experiences,
    }


def merge_extracted_documents(parsed_docs: List[Dict[str, Any]]) -> Dict[str, Any]:
    merged: Dict[str, Dict[str, Any]] = {}
    conflicts: List[Dict[str, Any]] = []
    work_experiences: List[Dict[str, Any]] = []
    seen_exp = set()

    for doc in parsed_docs:
        for key, item in (doc.get("fields") or {}).items():
            if not item or not item.get("value"):
                continue
            if key not in merged:
                merged[key] = dict(item)
                continue
            existing = merged[key]
            if existing["value"].strip().lower() == item["value"].strip().lower():
                continue
            # Conflict across documents
            conflicts.append({
                "key": key,
                "label": item.get("label", key),
                "values": [
                    {"value": existing["value"], "source_document": existing.get("source_document", ""), "source_page": existing.get("source_page", 1)},
                    {"value": item["value"], "source_document": item.get("source_document", ""), "source_page": item.get("source_page", 1)},
                ],
            })
            existing["validation_status"] = "conflict"
            existing["warning"] = f"Also found '{item['value']}' in {item.get('source_document', 'another doc')}"

        for exp in (doc.get("work_experiences") or []):
            sig = (
                (exp.get("organization_name") or "").lower(),
                (exp.get("designation_rank") or "").lower(),
                exp.get("from_date") or "",
            )
            if sig in seen_exp:
                continue
            seen_exp.add(sig)
            work_experiences.append(exp)

    # Flat profile_data dict matching public.profile_upload_data columns
    profile_data: Dict[str, Any] = {k: v["value"] for k, v in merged.items() if v.get("value")}

    # Ensure integer columns are typed properly
    for yr_col in ("ssc_passing_year", "hsc_passing_year", "graduation_passing_year", "masters_passing_year"):
        if yr_col in profile_data:
            digits = re.sub(r"\D+", "", str(profile_data[yr_col]))
            if len(digits) == 4:
                profile_data[yr_col] = int(digits)
            else:
                profile_data.pop(yr_col, None)

    return {
        "fields": merged,
        "profile_data": profile_data,
        "conflicts": conflicts,
        "work_experiences": work_experiences,
    }
