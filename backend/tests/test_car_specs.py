# Tests GET /cars/spec-suggestions: the normal case (passes make/model/
# year through to the lookup and returns its result), a missing required
# query param, and that a lookup finding nothing still returns 200 with
# all-null fields rather than an error (never blocks onboarding), and the
# daily 'spec_lookup' cap, which fails OPEN: a limit hit or a broken usage
# counter both answer 200 with empty suggestions and skip the paid lookups.

from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.auth import get_current_user_id
from app.main import app
from app.services.usage_limiter import UsageCheckFailed, UsageLimitExceeded

client = TestClient(app)


@pytest.fixture(autouse=True)
def _logged_in_user():
    """CAR-24: every route now requires a logged-in caller, so these tests run
    as one (the real token check is covered by test_auth.py and
    test_auth_required.py)."""
    app.dependency_overrides[get_current_user_id] = lambda: "user-123"
    yield
    app.dependency_overrides.pop(get_current_user_id, None)


@pytest.fixture(autouse=True)
def _default_no_usage_limiting():
    """Every test runs as though the daily 'spec_lookup' check passes,
    except the cap tests at the bottom, which patch it themselves."""
    with patch("app.routers.car_specs.enforce_usage"):
        yield


def test_returns_suggestions_for_a_valid_request():
    with patch("app.routers.car_specs.get_spec_suggestions") as mock_lookup:
        mock_lookup.return_value = {
            "vehicle_confirmed": True,
            "engine_type": None,
            "fuel_efficiency": 14.5,
            "cylinders": 4,
            "drivetrain": "fwd",
            "transmission": "a",
        }

        response = client.get(
            "/cars/spec-suggestions",
            params={"make": "Honda", "model": "Civic", "year": 2020},
        )

    assert response.status_code == 200
    assert response.json() == {
        "vehicle_confirmed": True,
        "engine_type": None,
        "fuel_efficiency": 14.5,
        "cylinders": 4,
        "drivetrain": "fwd",
        "transmission": "a",
        # Not in the lookup result -> defaults to null in the response.
        "fuel_tank_capacity_liters": None,
        "fuel_tank_capacity_source": None,
    }
    mock_lookup.assert_called_once_with("Honda", "Civic", 2020)


def test_missing_required_query_param_returns_422():
    response = client.get("/cars/spec-suggestions", params={"make": "Honda", "year": 2020})

    assert response.status_code == 422


def test_returns_200_with_all_null_fields_when_nothing_is_found():
    with patch("app.routers.car_specs.get_spec_suggestions") as mock_lookup:
        mock_lookup.return_value = {
            "vehicle_confirmed": False,
            "engine_type": None,
            "fuel_efficiency": None,
            "cylinders": None,
            "drivetrain": None,
            "transmission": None,
        }

        response = client.get(
            "/cars/spec-suggestions",
            params={"make": "Honda", "model": "SomeCarNotSoldInUS", "year": 2020},
        )

    assert response.status_code == 200
    assert response.json()["vehicle_confirmed"] is False


def test_passes_a_tank_capacity_through_when_the_lookup_has_one():
    with patch("app.routers.car_specs.get_spec_suggestions") as mock_lookup:
        mock_lookup.return_value = {
            "vehicle_confirmed": True,
            "engine_type": None,
            "fuel_efficiency": None,
            "cylinders": 4,
            "drivetrain": "fwd",
            "transmission": "a",
            "fuel_tank_capacity_liters": 50.0,
        }

        response = client.get(
            "/cars/spec-suggestions",
            params={"make": "Honda", "model": "Civic", "year": 2020},
        )

    assert response.json()["fuel_tank_capacity_liters"] == 50.0


def test_reports_where_the_tank_capacity_came_from():
    with patch("app.routers.car_specs.get_spec_suggestions") as mock_lookup:
        mock_lookup.return_value = {
            "vehicle_confirmed": True,
            "engine_type": None,
            "fuel_efficiency": None,
            "cylinders": 4,
            "drivetrain": "fwd",
            "transmission": "a",
            "fuel_tank_capacity_liters": 64.3,
            "fuel_tank_capacity_source": "ai_estimate",
        }

        response = client.get(
            "/cars/spec-suggestions",
            params={"make": "Toyota", "model": "Camry", "year": 2016},
        )

    body = response.json()
    assert body["fuel_tank_capacity_liters"] == 64.3
    assert body["fuel_tank_capacity_source"] == "ai_estimate"


# --- CAR-23: query parameter validation -----------------------------------
# make / model / year end up in outbound API URLs, so they are bounded and
# non-blank, and the year must be sane. Rejected values never reach the lookup.

import pytest  # noqa: E402


@pytest.mark.parametrize(
    "params",
    [
        {"make": "   ", "model": "Civic", "year": 2020},
        {"make": "Honda", "model": "   ", "year": 2020},
        {"make": "H" * 61, "model": "Civic", "year": 2020},
        {"make": "Honda", "model": "C" * 61, "year": 2020},
        {"make": "Honda", "model": "Civic", "year": 1899},
        {"make": "Honda", "model": "Civic", "year": 2101},
        {"make": "Honda", "model": "Civic", "year": -5},
        {"make": "Honda", "model": "Civic", "year": 99999999},
        {"make": "Honda", "model": "Civic", "year": "abc"},
    ],
)
def test_invalid_query_params_are_a_422_and_never_reach_the_lookup(params):
    with patch("app.routers.car_specs.get_spec_suggestions") as mock_lookup:
        response = client.get("/cars/spec-suggestions", params=params)

    assert response.status_code == 422
    mock_lookup.assert_not_called()


@pytest.mark.parametrize("year", [1900, 2016, 2100])
def test_boundary_years_and_a_60_character_make_are_accepted(year):
    with patch("app.routers.car_specs.get_spec_suggestions") as mock_lookup:
        mock_lookup.return_value = {
            "vehicle_confirmed": False, "engine_type": None, "fuel_efficiency": None,
            "cylinders": None, "drivetrain": None, "transmission": None,
        }
        response = client.get(
            "/cars/spec-suggestions", params={"make": "H" * 60, "model": "Civic", "year": year}
        )

    assert response.status_code == 200


# --- Daily 'spec_lookup' cap (40 per user, api_limits) ----------------------
# Fails OPEN: autofill is a convenience, so a limit hit or a broken usage
# counter must never error and never block Car Onboarding. Both answer 200
# with every field empty (the user types the specs in) and skip the paid
# NHTSA / API Ninjas / LLM lookups.

EMPTY_SUGGESTIONS = {
    "vehicle_confirmed": False,
    "engine_type": None,
    "fuel_efficiency": None,
    "cylinders": None,
    "drivetrain": None,
    "transmission": None,
    "fuel_tank_capacity_liters": None,
    "fuel_tank_capacity_source": None,
}
CIVIC = {"make": "Honda", "model": "Civic", "year": 2020}


def _lookup_with_usage(usage_error=None):
    """GETs spec suggestions with enforce_usage raising `usage_error` (or
    passing when None). Returns (response, usage_mock, lookup_mock)."""
    with patch("app.routers.car_specs.enforce_usage", side_effect=usage_error) as usage, patch(
        "app.routers.car_specs.get_spec_suggestions",
        return_value={**EMPTY_SUGGESTIONS, "vehicle_confirmed": True, "cylinders": 4},
    ) as lookup:
        response = client.get("/cars/spec-suggestions", params=CIVIC)
    return response, usage, lookup


def test_under_the_cap_counts_one_spec_lookup_and_returns_the_suggestions():
    response, usage, lookup = _lookup_with_usage()

    assert response.status_code == 200
    assert response.json()["cylinders"] == 4
    usage.assert_called_once_with("user-123", "spec_lookup")
    lookup.assert_called_once_with("Honda", "Civic", 2020)


def test_at_the_cap_returns_empty_suggestions_not_an_error():
    response, _, lookup = _lookup_with_usage(UsageLimitExceeded("You've reached today's limit of 40."))

    assert response.status_code == 200
    assert response.json() == EMPTY_SUGGESTIONS
    lookup.assert_not_called()


def test_an_unreachable_counter_returns_empty_suggestions_not_an_error():
    response, _, lookup = _lookup_with_usage(UsageCheckFailed("connection refused"))

    assert response.status_code == 200
    assert response.json() == EMPTY_SUGGESTIONS
    lookup.assert_not_called()


def test_invalid_input_is_still_a_422_and_never_uses_up_the_allowance():
    with patch("app.routers.car_specs.enforce_usage") as usage:
        response = client.get("/cars/spec-suggestions", params={**CIVIC, "year": 1899})

    assert response.status_code == 422
    usage.assert_not_called()
