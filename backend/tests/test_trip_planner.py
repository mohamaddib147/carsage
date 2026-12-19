# Tests the Trip Planner endpoints: GET /fuel-prices and POST /estimate —
# the full route+cost+save flow, including authorization (a car that isn't
# the caller's own, and a missing/invalid session), CAR-42's
# traffic-adjusted cost estimate (_traffic_adjusted_efficiency directly,
# plus its wiring into the estimate response's
# estimated_cost_current_traffic_* fields — the original
# estimated_cost_lbp/usd and trips.estimated_cost stay the light-traffic
# figure), and the daily 'trip_estimate' cap (fail closed: a limit hit is a
# 429 and a broken counter a 503, and neither ever reaches Google or saves
# a trip).

from unittest.mock import MagicMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

from app.auth import get_current_user_id
from app.main import app
from app.routers.trip_planner import _traffic_adjusted_efficiency
from app.services.fuel_prices import FuelPriceError
from app.services.google_maps import GoogleMapsError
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
    """Every test runs as though the daily 'trip_estimate' check passes,
    except TestEstimateUsageLimit, which patches it itself."""
    with patch("app.routers.trip_planner.enforce_usage"):
        yield


def test_traffic_adjusted_efficiency_is_unchanged_with_no_traffic_slowdown():
    assert _traffic_adjusted_efficiency(10.0, 60, 60) == 10.0


def test_traffic_adjusted_efficiency_scales_linearly_below_the_cap():
    # 50% slower than the no-traffic baseline -> half of the max 30%
    # penalty (the cap is reached at a full 2x slowdown) -> 15% worse.
    result = _traffic_adjusted_efficiency(10.0, 60, 90)
    assert result == pytest.approx(10.0 / 1.15)


def test_traffic_adjusted_efficiency_caps_at_the_maximum_penalty():
    # A 2x slowdown hits the cap exactly...
    at_cap = _traffic_adjusted_efficiency(10.0, 60, 120)
    assert at_cap == pytest.approx(10.0 / 1.30)
    # ...and anything worse than that is capped at the same penalty, not
    # scaled further.
    way_over = _traffic_adjusted_efficiency(10.0, 60, 300)
    assert way_over == at_cap


def test_traffic_adjusted_efficiency_guards_against_a_zero_duration():
    assert _traffic_adjusted_efficiency(10.0, 0, 0) == 10.0


def test_returns_current_fuel_prices_in_lbp_and_usd():
    with patch("app.routers.trip_planner.read_price_snapshot") as mock_get_prices:
        mock_get_prices.return_value = ({
            "95_octane": 89700.0,
            "98_octane": 88850.0,
            "diesel": 73300.0,
        }, {})

        response = client.get("/trip-planner/fuel-prices")

    assert response.status_code == 200
    body = response.json()
    assert body["lbp_per_usd"] == 89700
    assert body["prices"]["95_octane"] == {
        "lbp_per_liter": 89700.0,
        "usd_per_liter": 1.0,
    }


def test_returns_a_clear_error_when_fuel_prices_are_unavailable():
    with patch("app.routers.trip_planner.read_price_snapshot") as mock_get_prices:
        mock_get_prices.side_effect = FuelPriceError(
            "Could not reach the fuel price source."
        )

        response = client.get("/trip-planner/fuel-prices")

    assert response.status_code == 503
    assert response.json() == {"detail": "Could not reach the fuel price source."}


def _mock_supabase_for_estimate(car_data, trip_id="trip-1", fuel_logs=None, fuel_logs_error=None):
    """Mocks supabase.table("cars")...maybe_single() to return `car_data`,
    and supabase.table("trips").insert(...) to echo back the inserted row
    plus an id. Returns (mock_supabase, captured_insert_dict).

    CAR-61: also mocks supabase.table("fuel_logs").select(...).eq(...).eq(...)
    .execute() to return `fuel_logs` (default: none, so the rated figure is
    used, as before), or to raise `fuel_logs_error`. Every .eq(column, value)
    on fuel_logs is recorded in captured["fuel_logs_filters"].

    Matches supabase-py's real (surprising) behavior: maybe_single().execute()
    returns None outright — not a response object with .data = None — when
    nothing matches, which is why car_data=None here mocks execute() itself
    returning None.
    """
    mock_supabase = MagicMock()

    cars_table = MagicMock()
    cars_table.select.return_value.eq.return_value.eq.return_value.maybe_single.return_value.execute.return_value = (
        MagicMock(data=car_data) if car_data is not None else None
    )

    trips_table = MagicMock()
    captured = {}

    def insert(row):
        captured["row"] = row
        insert_result = MagicMock()
        insert_result.execute.return_value = MagicMock(data=[{"id": trip_id, **row}])
        return insert_result

    trips_table.insert.side_effect = insert

    fuel_logs_table = MagicMock()

    class _FuelLogsQuery:
        def select(self, _columns):
            return self

        def eq(self, column, value):
            # setdefault: the key only exists once the query really ran, so a
            # test asserting "nothing was touched" (captured == {}) still holds.
            captured.setdefault("fuel_logs_filters", []).append((column, value))
            return self

        def execute(self):
            if fuel_logs_error is not None:
                raise fuel_logs_error
            return MagicMock(data=list(fuel_logs or []))

    fuel_logs_table.select.side_effect = lambda columns: _FuelLogsQuery().select(columns)

    mock_supabase.table.side_effect = lambda name: {
        "cars": cars_table,
        "trips": trips_table,
        "fuel_logs": fuel_logs_table,
    }[name]

    return mock_supabase, captured


class TestPostEstimate:
    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def test_estimates_cost_using_the_default_fuel_price_and_saves_the_trip(self):
        mock_supabase, captured = _mock_supabase_for_estimate(
            {"fuel_efficiency": 10, "fuel_type": "Gasoline"}
        )
        with patch("app.routers.trip_planner.supabase", mock_supabase), patch(
            "app.routers.trip_planner.get_route_summary"
        ) as mock_route, patch(
            "app.routers.trip_planner.read_price_snapshot"
        ) as mock_prices:
            mock_route.return_value = {
                "distance_km": 100.0,
                "duration_min": 60,
                "duration_in_traffic_min": 75,
            }
            mock_prices.return_value = ({"95_octane": 90000.0}, {})

            response = client.post(
                "/trip-planner/estimate",
                json={
                    "car_id": "00000000-0000-4000-8000-000000000001",
                    "origin": "Beirut",
                    "destination": "Tripoli",
                },
            )

        assert response.status_code == 200
        body = response.json()
        # 100 km / 10 km/L = 10 L; 10 L * 90000 LBP/L = 900000 LBP.
        assert body["estimated_cost_lbp"] == 900000.0
        assert body["estimated_cost_usd"] == round(900000 / 89700, 2)
        assert body["fuel_price_used_lbp"] == 90000.0
        # duration_in_traffic_min=75 vs duration_min=60 -> 1.25x -> a 7.5%
        # traffic penalty (half of the cap, since the cap is a 2x slowdown).
        assert body["estimated_cost_current_traffic_lbp"] == 967500.0
        assert body["estimated_cost_current_traffic_usd"] == round(967500 / 89700, 2)
        assert captured["row"]["user_id"] == "user-123"
        assert captured["row"]["car_id"] == "00000000-0000-4000-8000-000000000001"
        # trips.estimated_cost stays the light-traffic figure, unchanged.
        assert captured["row"]["estimated_cost"] == 900000.0

    @pytest.mark.parametrize(
        "route_extra, expected",
        [({"route_polyline": "_p~iF~ps|U_ulLnnqC"}, "_p~iF~ps|U_ulLnnqC"), ({}, None)],
    )
    def test_estimate_returns_the_route_polyline_but_does_not_persist_it(
        self, route_extra, expected
    ):
        mock_supabase, captured = _mock_supabase_for_estimate(
            {"fuel_efficiency": 10, "fuel_type": "Gasoline"}
        )
        with patch("app.routers.trip_planner.supabase", mock_supabase), patch(
            "app.routers.trip_planner.get_route_summary"
        ) as mock_route, patch(
            "app.routers.trip_planner.read_price_snapshot"
        ) as mock_prices:
            mock_route.return_value = {
                "distance_km": 100.0,
                "duration_min": 60,
                "duration_in_traffic_min": 60,
                **route_extra,
            }
            mock_prices.return_value = ({"95_octane": 90000.0}, {})

            response = client.post(
                "/trip-planner/estimate",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "origin": "Beirut", "destination": "Tripoli"},
            )

        assert response.status_code == 200
        assert response.json()["route_polyline"] == expected
        assert "route_polyline" not in captured["row"]

    def test_estimate_response_uses_the_light_traffic_figure_with_no_traffic_slowdown(
        self,
    ):
        mock_supabase, _ = _mock_supabase_for_estimate(
            {"fuel_efficiency": 10, "fuel_type": "Gasoline"}
        )
        with patch("app.routers.trip_planner.supabase", mock_supabase), patch(
            "app.routers.trip_planner.get_route_summary"
        ) as mock_route, patch(
            "app.routers.trip_planner.read_price_snapshot"
        ) as mock_prices:
            mock_route.return_value = {
                "distance_km": 100.0,
                "duration_min": 60,
                "duration_in_traffic_min": 60,
            }
            mock_prices.return_value = ({"95_octane": 90000.0}, {})

            response = client.post(
                "/trip-planner/estimate",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "origin": "Beirut", "destination": "Tripoli"},
            )

        body = response.json()
        assert body["estimated_cost_current_traffic_lbp"] == body["estimated_cost_lbp"]

    def test_uses_a_user_provided_fuel_price_override_instead_of_the_default(self):
        mock_supabase, captured = _mock_supabase_for_estimate(
            {"fuel_efficiency": 10, "fuel_type": "Gasoline"}
        )
        with patch("app.routers.trip_planner.supabase", mock_supabase), patch(
            "app.routers.trip_planner.get_route_summary"
        ) as mock_route, patch(
            "app.routers.trip_planner.read_price_snapshot"
        ) as mock_prices:
            mock_route.return_value = {
                "distance_km": 100.0,
                "duration_min": 60,
                "duration_in_traffic_min": 75,
            }

            response = client.post(
                "/trip-planner/estimate",
                json={
                    "car_id": "00000000-0000-4000-8000-000000000001",
                    "origin": "Beirut",
                    "destination": "Tripoli",
                    "fuel_price_per_liter_lbp": 100000,
                },
            )

        assert response.status_code == 200
        assert response.json()["fuel_price_used_lbp"] == 100000.0
        assert response.json()["estimated_cost_lbp"] == 1000000.0
        mock_prices.assert_not_called()

    def test_maps_diesel_car_to_the_diesel_price(self):
        mock_supabase, captured = _mock_supabase_for_estimate(
            {"fuel_efficiency": 15, "fuel_type": "Diesel"}
        )
        with patch("app.routers.trip_planner.supabase", mock_supabase), patch(
            "app.routers.trip_planner.get_route_summary"
        ) as mock_route, patch(
            "app.routers.trip_planner.read_price_snapshot"
        ) as mock_prices:
            mock_route.return_value = {
                "distance_km": 30.0,
                "duration_min": 20,
                "duration_in_traffic_min": 25,
            }
            mock_prices.return_value = ({"diesel": 73300.0}, {})

            response = client.post(
                "/trip-planner/estimate",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "origin": "A", "destination": "B"},
            )

        assert response.status_code == 200
        assert response.json()["fuel_price_used_lbp"] == 73300.0

    @pytest.mark.parametrize(
        "car, expected_price",
        [
            ({"fuel_efficiency": 10, "fuel_type": "Gasoline", "preferred_fuel_grade": "98_octane"}, 95000.0),
            ({"fuel_efficiency": 10, "fuel_type": "Gasoline", "preferred_fuel_grade": None}, 90000.0),
            # A stale 98 preference never overrides a diesel car's own fuel.
            ({"fuel_efficiency": 10, "fuel_type": "Diesel", "preferred_fuel_grade": "98_octane"}, 73300.0),
        ],
    )
    def test_uses_the_owners_preferred_gasoline_grade(self, car, expected_price):
        mock_supabase, _ = _mock_supabase_for_estimate(car)
        with patch("app.routers.trip_planner.supabase", mock_supabase), patch(
            "app.routers.trip_planner.get_route_summary"
        ) as mock_route, patch(
            "app.routers.trip_planner.read_price_snapshot"
        ) as mock_prices:
            mock_route.return_value = {"distance_km": 30.0, "duration_min": 20, "duration_in_traffic_min": 25}
            mock_prices.return_value = ({"95_octane": 90000.0, "98_octane": 95000.0, "diesel": 73300.0}, {})

            response = client.post(
                "/trip-planner/estimate",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "origin": "A", "destination": "B"},
            )

        assert response.status_code == 200
        assert response.json()["fuel_price_used_lbp"] == expected_price

    def test_returns_404_for_a_car_that_is_not_the_callers_own(self):
        mock_supabase, _ = _mock_supabase_for_estimate(None)
        with patch("app.routers.trip_planner.supabase", mock_supabase):
            response = client.post(
                "/trip-planner/estimate",
                json={
                    "car_id": "00000000-0000-4000-8000-000000000002",
                    "origin": "Beirut",
                    "destination": "Tripoli",
                },
            )

        assert response.status_code == 404

    def test_returns_400_when_the_car_has_no_fuel_efficiency_set(self):
        mock_supabase, _ = _mock_supabase_for_estimate(
            {"fuel_efficiency": None, "fuel_type": "Gasoline"}
        )
        with patch("app.routers.trip_planner.supabase", mock_supabase):
            response = client.post(
                "/trip-planner/estimate",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "origin": "A", "destination": "B"},
            )

        assert response.status_code == 400
        assert "fuel efficiency" in response.json()["detail"].lower()

    def test_returns_400_for_an_electric_car_with_no_manual_price_override(self):
        mock_supabase, _ = _mock_supabase_for_estimate(
            {"fuel_efficiency": 6, "fuel_type": "Electric"}
        )
        with patch("app.routers.trip_planner.supabase", mock_supabase):
            response = client.post(
                "/trip-planner/estimate",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "origin": "A", "destination": "B"},
            )

        assert response.status_code == 400
        assert "electric" in response.json()["detail"].lower()

    def test_returns_a_clear_error_when_the_maps_lookup_fails(self):
        mock_supabase, _ = _mock_supabase_for_estimate(
            {"fuel_efficiency": 10, "fuel_type": "Gasoline"}
        )
        with patch("app.routers.trip_planner.supabase", mock_supabase), patch(
            "app.routers.trip_planner.get_route_summary"
        ) as mock_route, patch(
            "app.routers.trip_planner.read_price_snapshot"
        ) as mock_prices:
            mock_route.side_effect = GoogleMapsError("Could not find a route.", user_fault=True)
            mock_prices.return_value = ({"95_octane": 90000.0}, {})

            response = client.post(
                "/trip-planner/estimate",
                json={"car_id": "00000000-0000-4000-8000-000000000001", "origin": "???", "destination": "!!!"},
            )

        assert response.status_code == 400
        assert response.json() == {"detail": "Could not find a route."}


# --- PLAN-11: bad address (400) vs. maps outage (503) ---------------------
# Only httpx.get is mocked, so the real get_route_summary classifies each
# Google reply exactly as it would in production.


def _estimate_with_google_reply(google_get):
    """Posts an estimate with httpx.get replaced by `google_get` (a fake reply
    function, or an exception to raise); returns (response, captured insert)."""
    mock_supabase, captured = _mock_supabase_for_estimate(
        {"fuel_efficiency": 10, "fuel_type": "Gasoline"}
    )
    with patch("app.routers.trip_planner.supabase", mock_supabase), patch(
        "app.routers.trip_planner.read_price_snapshot",
        return_value=({"95_octane": 90000.0}, {}),
    ), patch("app.services.google_maps.httpx.get", side_effect=google_get):
        response = client.post(
            "/trip-planner/estimate",
            json={"car_id": "00000000-0000-4000-8000-000000000001", "origin": "A", "destination": "B"},
        )
    return response, captured


def _google_json(body, status_code=200):
    """A fake httpx reply carrying `body` as JSON."""
    reply = MagicMock()
    reply.status_code = status_code
    reply.json.return_value = body
    return reply


OUTAGE_MESSAGE = "The maps service is not answering right now. Please try again in a minute."


@pytest.mark.parametrize(
    "status, message",
    [
        ("ZERO_RESULTS", "Could not find a route between that origin and destination. Check that both addresses are valid."),
        ("NOT_FOUND", "Could not find a route between that origin and destination. Check that both addresses are valid."),
        ("MAX_ROUTE_LENGTH_EXCEEDED", "Could not calculate a route for the given addresses."),
    ],
)
def test_a_bad_address_stays_400_with_the_old_wording(status, message):
    response, captured = _estimate_with_google_reply(lambda *a, **k: _google_json({"status": status}))

    assert response.status_code == 400
    assert response.json() == {"detail": message}
    assert "row" not in captured


@pytest.mark.parametrize(
    "google_get",
    [
        lambda *a, **k: _google_json({"status": "OVER_QUERY_LIMIT"}),
        lambda *a, **k: _google_json({"status": "REQUEST_DENIED"}),
        lambda *a, **k: _google_json({"status": "OK", "routes": [{"legs": [{
            "distance": {"value": 1000}, "duration": {"value": 60}, "duration_in_traffic": {},
        }]}]}),
        httpx.ReadTimeout("timed out"),
        httpx.ConnectError("refused"),
    ],
    ids=["over_query_limit", "request_denied", "bad_traffic_shape", "timeout", "transport"],
)
def test_a_maps_outage_is_503_never_400_or_500(google_get):
    response, captured = _estimate_with_google_reply(google_get)

    assert response.status_code == 503
    assert response.json() == {"detail": OUTAGE_MESSAGE}
    assert "row" not in captured


def test_over_query_limit_logs_one_warning_with_the_status(caplog):
    with caplog.at_level("WARNING"):
        response, _ = _estimate_with_google_reply(lambda *a, **k: _google_json({"status": "OVER_QUERY_LIMIT"}))

    warnings = [r for r in caplog.records if r.name == "app.services.google_maps" and r.levelname == "WARNING"]
    assert response.status_code == 503
    assert len(warnings) == 1
    assert "OVER_QUERY_LIMIT" in warnings[0].getMessage()


def test_estimate_requires_authentication():
    # Hits the real get_current_user_id (the autouse logged-in-user fixture is
    # switched off for this test), which requires a valid Authorization header.
    app.dependency_overrides.pop(get_current_user_id, None)
    response = client.post(
        "/trip-planner/estimate",
        json={"car_id": "00000000-0000-4000-8000-000000000001", "origin": "A", "destination": "B"},
    )

    assert response.status_code == 401


# --- CAR-23: server-side input validation --------------------------------
# Every field is checked on the server regardless of what the UI allows: ids
# must be UUIDs (a malformed id is a 422, not a Postgres crash), places are
# trimmed and 1-300 characters, and a fuel price override is positive,
# bounded and finite. Rejected input must never reach the DB or Google.


class TestEstimateInputValidation:
    URL = "/trip-planner/estimate"
    CAR = "00000000-0000-4000-8000-000000000001"

    def setup_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def teardown_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def _post(self, body=None, raw=None):
        mock_supabase, captured = _mock_supabase_for_estimate(
            {"fuel_efficiency": 10, "fuel_type": "Gasoline"}
        )
        route = {"distance_km": 10.0, "duration_min": 10, "duration_in_traffic_min": 10}
        with patch("app.routers.trip_planner.supabase", mock_supabase), patch(
            "app.routers.trip_planner.get_route_summary", return_value=route
        ) as mock_route, patch(
            "app.routers.trip_planner.read_price_snapshot",
            return_value=({"95_octane": 90000.0}, {}),
        ):
            if raw is not None:
                response = client.post(
                    self.URL, content=raw, headers={"Content-Type": "application/json"}
                )
            else:
                response = client.post(self.URL, json=body)
        return response, mock_supabase, captured, mock_route

    def _body(self, **over):
        body = {"car_id": self.CAR, "origin": "Beirut", "destination": "Tripoli"}
        body.update(over)
        return body

    @pytest.mark.parametrize("car_id", ["not-a-uuid", "car-1", "", "1", "' or 1=1 --", "0" * 200],
        ids=["not-a-uuid", "car-1", "empty", "one", "sql-injection", "200-zeros"])
    def test_a_malformed_car_id_is_a_422_and_touches_nothing(self, car_id):
        response, mock_supabase, captured, mock_route = self._post(self._body(car_id=car_id))

        assert response.status_code == 422
        mock_supabase.table.assert_not_called()
        mock_route.assert_not_called()
        assert captured == {}

    @pytest.mark.parametrize("field", ["destination", "origin"])
    @pytest.mark.parametrize("value", ["", "     ", "\t\n", "X" * 301, "X" * 200_000],
        ids=["empty", "spaces", "tab-newline", "301-chars", "200k-chars"])
    def test_blank_or_oversized_places_are_a_422_and_touch_nothing(self, field, value):
        response, mock_supabase, _, mock_route = self._post(self._body(**{field: value}))

        assert response.status_code == 422
        mock_supabase.table.assert_not_called()
        mock_route.assert_not_called()

    def test_a_place_of_exactly_300_characters_is_accepted_and_trimmed(self):
        response, _, captured, mock_route = self._post(
            self._body(destination="  " + "D" * 300 + "  ")
        )

        assert response.status_code == 200
        assert captured["row"]["destination"] == "D" * 300
        mock_route.assert_called_once_with("Beirut", "D" * 300)

    @pytest.mark.parametrize("price", [0, -1, -0.01, 10_000_001, 1e300, "abc", None])
    def test_an_invalid_fuel_price_override_is_a_422(self, price):
        if price is None:
            # null just means "use the default price" — accepted.
            response, *_ = self._post(self._body(fuel_price_per_liter_lbp=None))
            assert response.status_code == 200
            return
        response, mock_supabase, *_ = self._post(self._body(fuel_price_per_liter_lbp=price))

        assert response.status_code == 422
        mock_supabase.table.assert_not_called()

    @pytest.mark.parametrize("literal", ["Infinity", "-Infinity", "NaN"])
    def test_non_finite_fuel_prices_are_rejected(self, literal):
        raw = (
            '{"car_id": "%s", "origin": "Beirut", "destination": "Tripoli", '
            '"fuel_price_per_liter_lbp": %s}' % (self.CAR, literal)
        )

        response, mock_supabase, *_ = self._post(raw=raw)

        assert response.status_code == 422
        mock_supabase.table.assert_not_called()

    @pytest.mark.parametrize("price", [0.01, 140500, 10_000_000])
    def test_fuel_prices_inside_the_bounds_are_accepted(self, price):
        response, *_ = self._post(self._body(fuel_price_per_liter_lbp=price))

        assert response.status_code == 200


# ---------------------------------------------------------------------------
# CAR-61: real km/L from the Fuel Log vs the car's rated fuel_efficiency.
#
# Numbers are picked so using the WRONG source gives a visibly different cost:
# rated = 12 km/L, real = 9 km/L (every interval is 180 km on 20 L), a 90 km
# trip at 100,000 LBP/L costs 750,000 LBP on rated vs 1,000,000 LBP on real.
# 3 intervals of 180 km = 540 km, clearing the 500 km Trip Planner floor.
# ---------------------------------------------------------------------------

CAR_ID = "00000000-0000-4000-8000-000000000001"
RATED = {"fuel_efficiency": 12, "fuel_type": "Gasoline"}


def _fill_ups(intervals, start_km=10000, distance=180, liters=20):
    """`intervals + 1` fill-ups for one car, each 180 km and 20 L apart (9 km/L)."""
    return [
        {
            "filled_at": f"2026-09-{day + 1:02d}",
            "created_at": f"2026-09-{day + 1:02d}T10:00:00+00:00",
            "liters": liters,
            "full_tank": True,
            "odometer_km": start_km + day * distance,
        }
        for day in range(intervals + 1)
    ]


def _estimate(car_data, fuel_logs=None, fuel_logs_error=None, traffic_min=60):
    mock_supabase, captured = _mock_supabase_for_estimate(
        car_data, fuel_logs=fuel_logs, fuel_logs_error=fuel_logs_error
    )
    with patch("app.routers.trip_planner.supabase", mock_supabase), patch(
        "app.routers.trip_planner.get_route_summary"
    ) as mock_route:
        mock_route.return_value = {
            "distance_km": 90.0,
            "duration_min": 60,
            "duration_in_traffic_min": traffic_min,
        }
        response = client.post(
            "/trip-planner/estimate",
            json={
                "car_id": CAR_ID,
                "origin": "Beirut",
                "destination": "Byblos",
                "fuel_price_per_liter_lbp": 100000,
            },
        )
    return response, captured


class TestEstimateRealVsRatedEfficiency:
    def test_uses_the_real_average_once_there_are_three_valid_intervals(self):
        response, captured = _estimate(RATED, fuel_logs=_fill_ups(3))

        assert response.status_code == 200
        body = response.json()
        assert body["efficiency_source"] == "real"
        assert body["efficiency_km_per_l"] == pytest.approx(9.0)
        assert body["real_interval_count"] == 3
        # 90 km / 9 km/L = 10 L * 100,000 = 1,000,000. On rated 12 it would be 750,000.
        assert body["estimated_cost_lbp"] == 1000000.0
        assert captured["row"]["estimated_cost"] == 1000000.0

    def test_falls_back_to_rated_with_only_two_valid_intervals_and_says_so(self):
        response, _ = _estimate(RATED, fuel_logs=_fill_ups(2))

        body = response.json()
        assert body["efficiency_source"] == "rated"
        assert body["efficiency_km_per_l"] == pytest.approx(12.0)
        assert body["real_interval_count"] == 2
        # 90 km / 12 km/L = 7.5 L * 100,000 = 750,000. On real 9 it would be 1,000,000.
        assert body["estimated_cost_lbp"] == 750000.0

    def test_falls_back_to_rated_with_no_fuel_log_at_all(self):
        response, _ = _estimate(RATED, fuel_logs=[])

        body = response.json()
        assert body["efficiency_source"] == "rated"
        assert body["real_interval_count"] == 0
        assert body["estimated_cost_lbp"] == 750000.0

    def test_legacy_fill_ups_without_odometer_readings_never_count(self):
        legacy = [{**row, "odometer_km": None} for row in _fill_ups(5)]
        response, _ = _estimate(RATED, fuel_logs=legacy)

        body = response.json()
        assert body["efficiency_source"] == "rated"
        assert body["real_interval_count"] == 0

    def test_falls_back_to_rated_when_enough_fill_ups_but_under_the_distance_floor(self):
        # 4 intervals (>= 3) but only 480 km measured (< 500 km floor): rated.
        response, _ = _estimate(RATED, fuel_logs=_fill_ups(4, distance=120, liters=20))

        body = response.json()
        assert body["real_interval_count"] == 4
        assert body["efficiency_source"] == "rated"
        assert body["estimated_cost_lbp"] == 750000.0

    def test_an_implausible_interval_does_not_count_toward_the_three(self):
        rows = _fill_ups(2)  # two valid 9 km/L intervals
        # A third reading with an extra digit is an implausible step and is excluded.
        rows.append({"filled_at": "2026-09-04", "created_at": "2026-09-04T10:00:00+00:00", "liters": 20, "odometer_km": 1008000})
        response, _ = _estimate(RATED, fuel_logs=rows)

        body = response.json()
        assert body["efficiency_source"] == "rated"
        assert body["real_interval_count"] == 2

    def test_the_fuel_log_query_is_scoped_to_the_caller_and_the_car(self):
        _, captured = _estimate(RATED, fuel_logs=_fill_ups(3))

        assert ("user_id", "user-123") in captured["fuel_logs_filters"]
        assert ("car_id", CAR_ID) in captured["fuel_logs_filters"]

    def test_real_average_works_even_when_the_car_has_no_rated_figure(self):
        response, _ = _estimate({"fuel_efficiency": None, "fuel_type": "Gasoline"}, fuel_logs=_fill_ups(3))

        assert response.status_code == 200
        assert response.json()["efficiency_source"] == "real"

    def test_no_rated_figure_and_not_enough_data_is_the_same_400_as_before(self):
        response, _ = _estimate({"fuel_efficiency": None, "fuel_type": "Gasoline"}, fuel_logs=_fill_ups(1))

        assert response.status_code == 400
        assert "fuel efficiency" in response.json()["detail"].lower()

    def test_a_failed_fuel_log_read_falls_back_to_rated_instead_of_failing(self):
        response, _ = _estimate(RATED, fuel_logs_error=RuntimeError("PostgREST down"))

        assert response.status_code == 200
        body = response.json()
        assert body["efficiency_source"] == "rated"
        assert body["estimated_cost_lbp"] == 750000.0

    def test_the_current_traffic_cost_is_also_based_on_the_real_average(self):
        # 120 vs 60 min = 2x slower -> the full 30% penalty: 9 / 1.3 km/L.
        response, _ = _estimate(RATED, fuel_logs=_fill_ups(3), traffic_min=120)

        body = response.json()
        assert body["efficiency_source"] == "real"
        assert body["estimated_cost_current_traffic_lbp"] == round(90 / (9 / 1.3) * 100000, 0)


class TestEstimateCannotReachAnotherUsersFuelLog:
    """CAR-61 authorization: the real-average lookup can never use another
    user's fill-ups. These go through the REAL get_current_user_id (the JWT is
    checked by supabase.auth.get_user, mocked to say the token belongs to user
    B), not the test-only dependency override, so user_id provably comes from
    the verified token and nothing else."""

    A_CAR = "00000000-0000-4000-8000-0000000000aa"
    B_CAR = "00000000-0000-4000-8000-0000000000bb"

    def setup_method(self):
        app.dependency_overrides.pop(get_current_user_id, None)

    def teardown_method(self):
        app.dependency_overrides[get_current_user_id] = lambda: "user-123"

    def _post_as_user_b(self, mock_supabase, body):
        auth_supabase = MagicMock()
        auth_supabase.auth.get_user.return_value = MagicMock(user=MagicMock(id="user-B"))
        with patch("app.auth.supabase", auth_supabase), patch(
            "app.routers.trip_planner.supabase", mock_supabase
        ), patch("app.routers.trip_planner.get_route_summary") as mock_route:
            mock_route.return_value = {"distance_km": 90.0, "duration_min": 60, "duration_in_traffic_min": 60}
            response = client.post(
                "/trip-planner/estimate",
                json=body,
                headers={"Authorization": "Bearer token-of-user-B"},
            )
        auth_supabase.auth.get_user.assert_called_once_with("token-of-user-B")
        return response

    def test_user_b_asking_for_user_a_car_gets_404_and_a_fuel_log_is_never_read(self):
        # The cars lookup is filtered by the caller's id, so A's car isn't found
        # for B (what the real query returns: nothing).
        mock_supabase, captured = _mock_supabase_for_estimate(None, fuel_logs=_fill_ups(5))
        response = self._post_as_user_b(
            mock_supabase,
            {"car_id": self.A_CAR, "origin": "Beirut", "destination": "Byblos", "fuel_price_per_liter_lbp": 100000},
        )

        assert response.status_code == 404
        assert "fuel_logs_filters" not in captured  # A's fill-ups were never queried
        assert "row" not in captured  # no trip saved
        body = response.json()
        assert "efficiency_km_per_l" not in body and "real_interval_count" not in body
        cars_query = mock_supabase.table("cars").select.return_value
        assert cars_query.eq.call_args.args == ("id", self.A_CAR)
        assert cars_query.eq.return_value.eq.call_args.args == ("user_id", "user-B")

    def test_a_user_id_in_the_request_body_is_ignored_the_token_decides(self):
        # B's own car, but the body claims to be user A: every query must still
        # use B (from the verified token), never the body's value.
        mock_supabase, captured = _mock_supabase_for_estimate(RATED, fuel_logs=[])
        response = self._post_as_user_b(
            mock_supabase,
            {"car_id": self.B_CAR, "user_id": "user-A", "origin": "Beirut", "destination": "Byblos", "fuel_price_per_liter_lbp": 100000},
        )

        assert response.status_code == 200
        assert ("user_id", "user-B") in captured["fuel_logs_filters"]
        assert ("user_id", "user-A") not in captured["fuel_logs_filters"]
        assert ("car_id", self.B_CAR) in captured["fuel_logs_filters"]
        assert captured["row"]["user_id"] == "user-B"
        assert response.json()["efficiency_source"] == "rated"  # B has no fill-ups of his own

    def test_without_a_valid_token_nothing_is_looked_up_at_all(self):
        mock_supabase, captured = _mock_supabase_for_estimate(RATED, fuel_logs=_fill_ups(5))
        with patch("app.routers.trip_planner.supabase", mock_supabase):
            response = client.post(
                "/trip-planner/estimate",
                json={"car_id": self.A_CAR, "user_id": "user-A", "origin": "Beirut", "destination": "Byblos"},
            )

        assert response.status_code == 401
        mock_supabase.table.assert_not_called()
        assert captured == {}

    def test_the_request_model_has_no_user_id_field(self):
        from app.routers.trip_planner import EstimateTripRequest

        assert "user_id" not in EstimateTripRequest.model_fields


# ---------------------------------------------------------------------------
# Daily 'trip_estimate' cap (40 per user, api_limits). Fails CLOSED: every
# estimate costs a Google Maps call, so a limit hit (429, the limiter's own
# message) and a broken counter (503, a plain message) both stop before
# Google is called and before a trip is saved.
# ---------------------------------------------------------------------------


class TestEstimateUsageLimit:
    BODY = {
        "car_id": CAR_ID,
        "origin": "Beirut",
        "destination": "Byblos",
        "fuel_price_per_liter_lbp": 100000,
    }
    ROUTE = {"distance_km": 90.0, "duration_min": 60, "duration_in_traffic_min": 60}

    def _post(self, car_data=RATED, usage_error=None):
        """Posts an estimate with enforce_usage raising `usage_error` (or
        passing when None). Returns (response, usage_mock, route_mock,
        captured) — captured["row"] only exists if a trip was saved."""
        mock_supabase, captured = _mock_supabase_for_estimate(car_data)
        with patch("app.routers.trip_planner.supabase", mock_supabase), patch(
            "app.routers.trip_planner.enforce_usage", side_effect=usage_error
        ) as usage, patch(
            "app.routers.trip_planner.get_route_summary", return_value=self.ROUTE
        ) as route:
            response = client.post("/trip-planner/estimate", json=self.BODY)
        return response, usage, route, captured

    def test_under_the_cap_counts_one_trip_estimate_and_plans_the_trip(self):
        response, usage, route, captured = self._post()

        assert response.status_code == 200
        usage.assert_called_once_with("user-123", "trip_estimate")
        route.assert_called_once()
        assert "row" in captured

    def test_at_the_cap_is_a_429_with_the_limiters_message_and_no_google_call(self):
        message = "You've reached today's limit of 40 for this feature. It resets at midnight Beirut time."

        response, _, route, captured = self._post(usage_error=UsageLimitExceeded(message))

        assert response.status_code == 429
        assert response.json() == {"detail": message}
        route.assert_not_called()
        assert "row" not in captured

    def test_an_unreachable_counter_is_a_plain_503_and_no_google_call(self):
        response, _, route, captured = self._post(usage_error=UsageCheckFailed("connection refused"))

        assert response.status_code == 503
        detail = response.json()["detail"]
        assert "connection refused" not in detail
        assert "try again" in detail.lower()
        route.assert_not_called()
        assert "row" not in captured

    def test_a_car_that_is_not_the_callers_never_uses_up_the_allowance(self):
        response, usage, route, _ = self._post(car_data=None)

        assert response.status_code == 404
        usage.assert_not_called()
        route.assert_not_called()

    def test_a_car_with_no_fuel_efficiency_is_refused_without_using_up_the_allowance(self):
        response, usage, route, _ = self._post(car_data={"fuel_efficiency": None, "fuel_type": "Gasoline"})

        assert response.status_code == 400
        usage.assert_not_called()
        route.assert_not_called()
