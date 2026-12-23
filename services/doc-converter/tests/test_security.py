import pytest

from app.security import UploadRejected, check_secret, safe_filename, sniff, validate_upload

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 32
PDF = b"%PDF-1.7\n" + b"0" * 32
JPEG = b"\xff\xd8\xff\xe0" + b"0" * 32


def test_sniff_detects_real_types():
    assert sniff(PNG) == "png"
    assert sniff(PDF) == "pdf"
    assert sniff(JPEG) == "jpeg"
    assert sniff(b"GIF89a") is None


def test_safe_filename_strips_paths():
    assert safe_filename("../../etc/passwd") == "passwd"
    assert safe_filename("C:\\Users\\x\\nid.png") == "nid.png"
    assert safe_filename("") == "document"


def test_validate_accepts_good_uploads():
    upload = validate_upload("nid.png", "image/png", PNG)
    assert upload.kind == "png"
    assert upload.size == len(PNG)


@pytest.mark.parametrize(
    "filename,mime,blob",
    [
        ("a.txt", "text/plain", PNG),
        ("a.png", "image/png", PDF),          # magic bytes lie
        ("a.png", "image/png", b""),          # empty
        ("a.pdf", "application/pdf", b"not a pdf"),
    ],
)
def test_validate_rejects_bad_uploads(filename, mime, blob):
    with pytest.raises(UploadRejected):
        validate_upload(filename, mime, blob)


def test_oversized_upload_is_rejected():
    from app import security

    with pytest.raises(UploadRejected) as excinfo:
        validate_upload("big.png", "image/png", PNG + b"0" * security.MAX_BYTES)
    assert excinfo.value.code == "file_too_large"


def test_secret_comparison():
    assert check_secret(None, "") is True, "no secret configured = open (dev only)"
    assert check_secret("abc", "abc") is True
    assert check_secret("abc", "abd") is False
    assert check_secret(None, "secret") is False
