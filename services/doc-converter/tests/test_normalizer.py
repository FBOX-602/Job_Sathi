from app import normalizer as nz


def test_bengali_digits_to_ascii():
    assert nz.bn_to_en("২০১৮") == "2018"
    assert nz.bn_to_en("৫.০০") == "5.00"
    assert nz.bn_to_en("Dhaka 2019") == "Dhaka 2019"


def test_dates_in_every_layout():
    assert nz.normalize_date("12/05/1998") == "1998-05-12"
    assert nz.normalize_date("1998-05-12") == "1998-05-12"
    assert nz.normalize_date("12 May 1998") == "1998-05-12"
    assert nz.normalize_date("১২ মে ১৯৯৮") == "1998-05-12"
    assert nz.normalize_date("May 12, 1998") == "1998-05-12"
    assert nz.normalize_date("31/02/1998") is None, "impossible dates are rejected"
    assert nz.normalize_date("not a date") is None


def test_gpa_year_board_mobile_nid_gender():
    assert nz.normalize_gpa("GPA ৫.০০ (Five)") == "5.00"
    assert nz.normalize_gpa("CGPA: 3.75") == "3.75"
    assert nz.normalize_gpa("9.99") is None
    assert nz.normalize_year("Passing Year: ২০১৮") == "2018"
    assert nz.normalize_board("Board: ঢাকা") == "Dhaka"
    assert nz.normalize_board("Chattogram") == "Chattogram"
    assert nz.normalize_mobile("+880 1712-345678") == "01712345678"
    assert nz.normalize_nid("NID: ১৯৯০ ১২৩৪ ৫৬৭৮৯০") == ""
    assert nz.normalize_nid("1234567890") == "1234567890"
    assert nz.normalize_gender("Female / মহিলা") == "Female"
    assert nz.normalize_email("Mail: Test.User@Example.COM") == "test.user@example.com"


def test_group_detection():
    assert nz.group_of("Group: Science") == "Science"
    assert nz.group_of("বিভাগ: মানবিক") == "Humanities"
    assert nz.group_of("Business Studies") == "Business Studies"
