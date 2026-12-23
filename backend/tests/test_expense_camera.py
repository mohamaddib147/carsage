# Tests POST /expenses/scan-receipt: the normal path, an unreadable photo, bad uploads,
# an unsafe image, a Gemini failure, and the shared "camera" cap (429, or 503 when the
# limiter itself fails). Being logged in is covered for every route by test_auth_required.py.

from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.auth import get_current_user_id
from app.main import app
from app.services.image_validation import InvalidImage
from app.services.llm_client import CAMERA_SCAN_FAILURE_MESSAGE, LLMError
from app.services.usage_limiter import UsageCheckFailed, UsageLimitExceeded

client = TestClient(app)
PATH = "/expenses/scan-receipt"
FIELDS = {"readable": True, "amount": 45.5, "currency": "USD", "date": "2026-10-05"}


@pytest.fixture(autouse=True)
def _logged_in_user():
    app.dependency_overrides[get_current_user_id] = lambda: "user-123"
    yield
    app.dependency_overrides.pop(get_current_user_id, None)


@pytest.fixture(autouse=True)
def mocks():
    """The cap passes, the image is fine and the receipt is readable, unless a test says otherwise."""
    with patch("app.routers.fuel_camera.enforce_usage") as usage, patch(
        "app.routers.expense_camera.validate_and_sanitize_image", return_value=(b"clean", "image/jpeg")
    ) as validate, patch("app.routers.expense_camera.extract_receipt_fields", return_value=FIELDS) as extract:
        yield {"usage": usage, "validate": validate, "extract": extract}


def _file(content_type="image/jpeg", size=1024):
    return {"file": ("receipt.jpg", b"x" * size, content_type)}


def test_returns_the_fields_and_counts_one_camera_use(mocks):
    response = client.post(PATH, files=_file())

    assert response.status_code == 200
    assert response.json() == FIELDS
    mocks["usage"].assert_called_once_with("user-123", "camera")
    mocks["extract"].assert_called_once_with(b"clean", "image/jpeg")  # the sanitized copy, never the raw upload


def test_an_unreadable_photo_is_not_an_error(mocks):
    mocks["extract"].return_value = {"readable": False, "amount": None, "currency": None, "date": None}
    response = client.post(PATH, files=_file())

    assert response.status_code == 200
    assert response.json()["readable"] is False


@pytest.mark.parametrize(
    "files", [None, _file("application/pdf"), _file("image/heic"), _file(size=0), _file(size=8 * 1024 * 1024 + 1)]
)
def test_a_bad_upload_is_refused_before_a_use_is_counted(mocks, files):
    assert client.post(PATH, files=files).status_code == 422
    mocks["usage"].assert_not_called()
    mocks["extract"].assert_not_called()


def test_an_unsafe_image_never_reaches_gemini(mocks):
    mocks["validate"].side_effect = InvalidImage("Not a readable photo.")
    response = client.post(PATH, files=_file())

    assert response.status_code == 422
    assert response.json()["detail"] == "Not a readable photo."
    mocks["extract"].assert_not_called()


def test_a_gemini_failure_is_a_plain_422(mocks):
    mocks["extract"].side_effect = LLMError(CAMERA_SCAN_FAILURE_MESSAGE)
    response = client.post(PATH, files=_file())

    assert response.status_code == 422
    assert response.json()["detail"] == CAMERA_SCAN_FAILURE_MESSAGE


@pytest.mark.parametrize("error, status", [(UsageLimitExceeded("capped"), 429), (UsageCheckFailed("blip"), 503)])
def test_the_cap_and_a_broken_limiter_both_refuse_the_scan(mocks, error, status):
    mocks["usage"].side_effect = error
    assert client.post(PATH, files=_file()).status_code == status
    mocks["extract"].assert_not_called()
