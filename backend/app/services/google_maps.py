# Isolates all calls to the Google Maps Directions API behind one
# function, so the rest of the app never talks to Google directly and the
# provider could be swapped later without touching the router.
#
# CAR-48: this used to call the Distance Matrix API, which returns no route
# geometry. The Directions API returns the same distance / duration /
# duration_in_traffic AND the route's encoded overview polyline in one call,
# so the Trip Planner's static map can draw the real driving route (one
# request, not two, and the cost/time figures come from the same route).
#
# PLAN-11: every failure says whether the user's addresses are at fault
# (GoogleMapsError.user_fault, a 400) or the maps service is (a 503), and
# service faults are logged with Google's status and the HTTP status only,
# never the URL, the key or the addresses.

import logging
import math

import httpx

from app.config import GOOGLE_MAPS_API_KEY

logger = logging.getLogger(__name__)

DIRECTIONS_URL = "https://maps.googleapis.com/maps/api/directions/json"

# Top-level Directions statuses that mean "we understood the request but
# there is no route for these addresses" (as opposed to a config/quota
# problem such as REQUEST_DENIED or OVER_QUERY_LIMIT). A tuple, not a set:
# a malformed reply's status can be unhashable (a list), which a set lookup
# would turn into a 500.
_NO_ROUTE_STATUSES = ("NOT_FOUND", "ZERO_RESULTS")

_NO_ROUTE_MESSAGE = (
    "Could not find a route between that origin and destination. "
    "Check that both addresses are valid."
)
_NO_CALCULATION_MESSAGE = "Could not calculate a route for the given addresses."


class GoogleMapsError(Exception):
    """Raised when a route can't be resolved. Its message is safe to show
    to the end user — never wraps a raw exception or stack trace."""

    def __init__(self, message: str, user_fault: bool = False):
        """
        Args:
            message: user-safe text describing the failure.
            user_fault: True when the user's addresses are the cause (no
                route, or a route too long); False when the maps service
                failed (network, timeout, quota, key, odd response).
        """
        super().__init__(message)
        self.user_fault = user_fault


def _service_fault(
    message: str, google_status=None, http_status=None, error_type=None
) -> GoogleMapsError:
    """
    Logs one warning for a maps-service failure and builds its error.

    Only the Google status, the HTTP status and an exception class name are
    logged: httpx error text and the request URL carry the API key and both
    addresses.

    Args:
        message: user-safe text for the GoogleMapsError.
        google_status: Directions top-level status, or None if none was read.
        http_status: HTTP status code of Google's reply, or None if none came.
        error_type: class name of the exception behind the fault, if any.

    Returns:
        A GoogleMapsError with user_fault=False, for the caller to raise.
    """
    logger.warning(
        "Google Maps service fault: google_status=%s http_status=%s error=%s",
        google_status,
        http_status,
        error_type,
    )
    return GoogleMapsError(message)


def get_route_summary(origin: str, destination: str) -> dict:
    """
    Looks up the driving route between two addresses via the Google Maps
    Directions API.

    Args:
        origin: Starting address or place name.
        destination: Destination address or place name.

    Returns:
        A dict with distance_km (float), duration_min (int),
        duration_in_traffic_min (int), and route_polyline (the route's
        encoded overview polyline, or None if Google didn't return one).

    Raises:
        GoogleMapsError: user_fault=True for NOT_FOUND, ZERO_RESULTS and
            MAX_ROUTE_LENGTH_EXCEEDED; user_fault=False (and one warning
            logged) for a transport error, timeout, HTTP error, unexpected
            response shape or any other status.
    """
    try:
        response = httpx.get(
            DIRECTIONS_URL,
            params={
                "origin": origin,
                "destination": destination,
                # Requesting traffic-adjusted duration requires a departure
                # time; "now" gives live traffic conditions.
                "departure_time": "now",
                "key": GOOGLE_MAPS_API_KEY,
            },
            timeout=10.0,
        )
        response.raise_for_status()
    except (httpx.HTTPError, httpx.InvalidURL) as error:
        http_status = (
            error.response.status_code
            if isinstance(error, httpx.HTTPStatusError)
            else None
        )
        raise _service_fault(
            "Could not reach the maps service. Please try again.",
            http_status=http_status,
            error_type=type(error).__name__,
        ) from error

    try:
        payload = response.json()
        status = payload.get("status")
    except (ValueError, AttributeError) as error:
        raise _service_fault(
            _NO_CALCULATION_MESSAGE,
            http_status=response.status_code,
            error_type=type(error).__name__,
        ) from error

    if status in _NO_ROUTE_STATUSES:
        raise GoogleMapsError(_NO_ROUTE_MESSAGE, user_fault=True)
    if status == "MAX_ROUTE_LENGTH_EXCEEDED":
        raise GoogleMapsError(_NO_CALCULATION_MESSAGE, user_fault=True)
    if status != "OK":
        raise _service_fault(
            _NO_CALCULATION_MESSAGE,
            google_status=status,
            http_status=response.status_code,
        )

    # Every read of Google's body sits in here, so an odd shape becomes a
    # service fault (503), never a 500.
    try:
        route = payload["routes"][0]
        leg = route["legs"][0]
        distance_m = leg["distance"]["value"]
        duration_s = leg["duration"]["value"]
        traffic_s = leg.get("duration_in_traffic", leg["duration"])["value"]
        # The JSON reader accepts NaN, Infinity and ints too big for a float
        # (OverflowError); none is a real route.
        if not all(math.isfinite(value) for value in (distance_m, duration_s, traffic_s)):
            raise ValueError("non-finite route figure")
        return {
            "distance_km": round(distance_m / 1000, 1),
            "duration_min": round(duration_s / 60),
            "duration_in_traffic_min": round(traffic_s / 60),
            "route_polyline": (route.get("overview_polyline") or {}).get("points") or None,
        }
    except (IndexError, KeyError, TypeError, AttributeError, ValueError, OverflowError) as error:
        raise _service_fault(
            _NO_CALCULATION_MESSAGE,
            google_status=status,
            http_status=response.status_code,
            error_type=type(error).__name__,
        ) from error
