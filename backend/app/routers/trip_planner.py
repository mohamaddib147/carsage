# Trip Planner endpoints: the current default fuel price, and the full
# cost-estimate flow that ties a Google Maps route + a car's fuel
# efficiency + a fuel price into a saved trip. All monetary figures
# (fuel_price_used, estimated_cost, in both `trips` and this router's
# responses) are LBP — the unit fuel_prices.py standardizes on — since
# liters * LBP/liter = LBP; USD is a display-only conversion, never the
# stored unit.
#
# CAR-42: the estimate response also includes a current-traffic-adjusted
# cost alongside the original light-traffic figure — see
# _traffic_adjusted_efficiency for the heuristic. Only the light-traffic
# figure is persisted to `trips.estimated_cost` (unchanged from before
# CAR-42); the traffic-adjusted one is response-only since it changes
# every time someone re-checks the same route.
#
# CAR-61: the estimate uses the car's REAL km/L (worked out from the caller's
# own Fuel Log odometer readings for that car, see
# app/services/real_efficiency.py) once it rests on at least
# MIN_INTERVALS_FOR_ESTIMATE fill-ups after the first and MIN_DISTANCE_KM_FOR_ESTIMATE
# km of measured driving; otherwise the rated
# `cars.fuel_efficiency`, exactly as before. The response says which one was
# used (`efficiency_source`) and the figure (`efficiency_km_per_l`).
#
# Each estimate counts against the caller's daily 'trip_estimate' cap
# (api_limits, app/services/usage_limiter.py). It FAILS CLOSED: every
# estimate is a paid Google Maps call, so a limit hit (429) and a broken
# usage counter (503) both stop before Google is called or a trip is saved.

import logging
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.auth import get_current_user_id
from app.services.fuel_prices import (
    LBP_PER_USD,
    FuelPriceError,
    read_price_snapshot,
    read_price_history,
    lbp_to_usd,
)
from app.services.google_maps import GoogleMapsError, get_route_summary
from app.services.real_efficiency import (
    MIN_DISTANCE_KM_FOR_ESTIMATE,
    MIN_INTERVALS_FOR_ESTIMATE,
    real_efficiency,
)
from app.services.usage_limiter import UsageCheckFailed, UsageLimitExceeded, enforce_usage
from app.supabase_client import supabase
from app.validation import FuelPriceLbp, PlaceText, RecordId

logger = logging.getLogger(__name__)

TRIP_ESTIMATE_FEATURE = "trip_estimate"
USAGE_CHECK_FAILED_MESSAGE = (
    "Trip estimates are unavailable right now. Please try again in a few minutes."
)
MAPS_UNAVAILABLE_MESSAGE = (
    "The maps service is not answering right now. Please try again in a minute."
)

# CAR-24: authentication is required for EVERY route on this router, declared
# once at the router level (`dependencies=[...]`) so an endpoint added later is
# protected by default instead of relying on someone remembering to add it.
# The caller's Supabase JWT is verified server-side (app/auth.py) before any
# handler — or request-body validation — runs. Only /health is public.
router = APIRouter(
    prefix="/trip-planner",
    tags=["trip-planner"],
    dependencies=[Depends(get_current_user_id)],
)


class PriceInfo(BaseModel):
    source: str
    updated_at: str
    stale: bool


class FuelPrice(BaseModel):
    lbp_per_liter: float
    usd_per_liter: float


class PriceObservation(BaseModel):
    date: str
    lbp_per_liter: float
    source: str


class FuelPricesResponse(BaseModel):
    history: dict[str, list[PriceObservation]] | None = None
    prices: dict[str, FuelPrice]
    details: dict[str, PriceInfo]
    lbp_per_usd: float


@router.get("/fuel-prices", response_model=FuelPricesResponse)
def get_fuel_prices(history: bool = False):
    """
    Returns the current default fuel price per liter, in both LBP and
    USD (fixed conversion rate — see fuel_prices.LBP_PER_USD), for each
    fuel type (95_octane, 98_octane, diesel). Used to prefill the Trip
    Planner's user-overridable fuel price field. Checked Tuesday and Friday — see
    app/services/fuel_prices.py.
    """
    try:
        prices_lbp, details = read_price_snapshot()
    except FuelPriceError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error

    observations = None
    if history:
        try:
            observations = read_price_history()
        except Exception:
            logger.warning("Could not load price history. Returning current prices only.")

    return {
        "history": observations,
        "details": details,
        "prices": {
            fuel_type: {
                "lbp_per_liter": price,
                "usd_per_liter": lbp_to_usd(price),
            }
            for fuel_type, price in prices_lbp.items()
        },
        "lbp_per_usd": LBP_PER_USD,
    }


# Traffic increases real-world fuel consumption beyond what distance
# alone implies (stop-and-go driving, idling, lower average speeds).
# There's no precise per-trip model for this without real vehicle
# telemetry, so this is a deliberately simple, capped heuristic (CAR-42):
# the current-traffic estimate's effective efficiency is reduced in
# proportion to how much slower the traffic-adjusted duration is than
# the no-traffic baseline, reaching this maximum penalty once traffic
# makes the trip twice as long as it would be with no traffic. 30% is
# roughly the commonly-cited city-vs-highway fuel economy gap — a
# reasonable ceiling so one severely congested route doesn't imply an
# absurd fuel penalty.
MAX_TRAFFIC_FUEL_PENALTY = 0.30


def _traffic_adjusted_efficiency(
    fuel_efficiency: float, duration_min: int, duration_in_traffic_min: int
) -> float:
    """
    Returns an effective km/L figure reduced for the current traffic
    conditions, capped at MAX_TRAFFIC_FUEL_PENALTY worse than the car's
    rated fuel_efficiency. No traffic slowdown (or Maps reporting an
    unusable duration_min) returns the rated efficiency unchanged.
    """
    if duration_min <= 0 or duration_in_traffic_min <= duration_min:
        return fuel_efficiency

    traffic_ratio = duration_in_traffic_min / duration_min
    penalty = min(MAX_TRAFFIC_FUEL_PENALTY, (traffic_ratio - 1.0) * MAX_TRAFFIC_FUEL_PENALTY)
    return fuel_efficiency / (1 + penalty)


def _price_bucket_for_car_fuel_type(
    car_fuel_type: str, preferred_grade: str | None = None
) -> str | None:
    """
    Maps a car's general fuel_type (from the Car Onboarding dropdown —
    Gasoline, Diesel, Hybrid, Electric, Other) onto one of the 3 grades
    fuel_prices.py actually tracks. Diesel maps directly; Electric has no
    liquid-fuel cost at all (returns None); everything else (Gasoline,
    Hybrid, Other) uses the owner's preferred grade (cars.preferred_fuel_grade,
    95 or 98), defaulting to 95-octane, the common regular grade.
    """
    normalized = car_fuel_type.strip().lower()
    if normalized == "diesel":
        return "diesel"
    if normalized == "electric":
        return None
    return "98_octane" if preferred_grade == "98_octane" else "95_octane"


class EstimateTripRequest(BaseModel):
    # RecordId (UUID): a malformed id is a clean 422, not a Postgres error.
    car_id: RecordId
    destination: PlaceText
    origin: PlaceText | None = None
    # Manual override for the fuel price, in LBP per liter. If omitted,
    # the current scraped/cached default for the car's fuel grade is used.
    # Positive, bounded, and never NaN/Infinity (CAR-23).
    fuel_price_per_liter_lbp: FuelPriceLbp | None = None


class EstimateTripResponse(BaseModel):
    id: str
    distance_km: float
    duration_min: int
    duration_in_traffic_min: int
    fuel_price_used_lbp: float
    price_info: PriceInfo | None = None
    # Light-traffic estimate: distance / the km/L used (the car's rated
    # fuel_efficiency, or its real Fuel Log average since CAR-61; see
    # efficiency_source) — this is what `trips.estimated_cost` persists.
    estimated_cost_lbp: float
    estimated_cost_usd: float
    # CAR-42: the same trip, but with fuel efficiency reduced for current
    # traffic conditions (see _traffic_adjusted_efficiency) — response-only,
    # never persisted, since it changes every time someone re-checks.
    estimated_cost_current_traffic_lbp: float
    estimated_cost_current_traffic_usd: float
    # CAR-48: encoded overview polyline of the driving route (response-only,
    # not persisted) so the results map can draw the real route.
    route_polyline: str | None = None
    # CAR-61 (response-only): which km/L the estimate used and its value, plus
    # how many valid Fuel Log intervals the real average rests on (0 = none).
    efficiency_source: Literal["real", "rated"]
    efficiency_km_per_l: float
    real_interval_count: int


def _real_efficiency_for_car(user_id: str, car_id: str) -> dict | None:
    """
    The car's real-world km/L from the caller's own Fuel Log (CAR-61), or None.

    The service role bypasses RLS, so the query is scoped explicitly to BOTH
    the caller (user_id) and the car: one user's or one car's readings can
    never feed another's estimate. Best-effort: if the read fails, the
    estimate falls back to the rated figure rather than failing.

    Args:
        user_id: the authenticated caller.
        car_id: a car already confirmed to belong to the caller.

    Returns:
        real_efficiency()'s dict, or None with no usable data or on error.
    """
    try:
        result = (
            supabase.table("fuel_logs")
            .select("filled_at, created_at, liters, full_tank, odometer_km")
            .eq("user_id", user_id)
            .eq("car_id", car_id)
            .execute()
        )
    except Exception:  # noqa: BLE001 - never block an estimate on this lookup
        logger.warning("Could not read fuel logs for the real km/L; using the rated figure.")
        return None
    return real_efficiency((result.data if result else None) or [])


@router.post("/estimate", response_model=EstimateTripResponse)
def post_estimate(
    payload: EstimateTripRequest,
    user_id: str = Depends(get_current_user_id),
):
    """
    The full Trip Planner flow: looks up the route via Google Maps,
    computes estimated fuel cost as
    (distance_km / km_per_liter) * fuel_price_per_liter,
    and saves the result as a new row in `trips`. km_per_liter is the car's
    real average from its Fuel Log when that rests on at least
    MIN_INTERVALS_FOR_ESTIMATE fill-ups after the first and
    MIN_DISTANCE_KM_FOR_ESTIMATE km of measured driving (CAR-61), else its rated
    fuel_efficiency.

    Requires a valid Supabase session (Authorization: Bearer <jwt>) so
    the trip can be attributed to the right user, and so `car_id` can be
    checked against that user's own cars — the backend uses the service
    role key elsewhere, which bypasses RLS, so this check is done
    explicitly here rather than relied on implicitly.

    Counts one use of the caller's daily 'trip_estimate' allowance just
    before Google is called (fail closed, see the module header).

    Args:
        payload: car_id, origin, destination and an optional fuel price
            override in LBP per liter.
        user_id: the authenticated caller, from the verified JWT.

    Returns:
        The saved trip's id plus the distance, durations, fuel price used,
        light- and current-traffic cost (LBP and USD), route polyline and
        which km/L was used (EstimateTripResponse).

    Raises:
        HTTPException: 400 no origin / no km/L / electric car / no route
            for these addresses, 404 car not the caller's, 429 today's limit
            reached, 503 fuel price, usage counter or maps service
            unavailable.
    """
    if not payload.origin:
        raise HTTPException(
            status_code=400, detail="Origin is required to calculate a route."
        )

    car_result = (
        supabase.table("cars")
        .select("fuel_efficiency, fuel_type, preferred_fuel_grade")
        .eq("id", str(payload.car_id))
        .eq("user_id", user_id)
        .maybe_single()
        .execute()
    )
    # supabase-py's maybe_single().execute() returns None outright (not a
    # response object with .data = None) when nothing matches.
    car_data = car_result.data if car_result else None
    if not car_data:
        raise HTTPException(status_code=404, detail="Car not found.")

    # CAR-61: real average if there is enough Fuel Log data, else rated. "Enough"
    # is at least MIN_INTERVALS_FOR_ESTIMATE fill-ups after the first AND at least
    # MIN_DISTANCE_KM_FOR_ESTIMATE km measured, so a handful of short hops can't set
    # the figure. The rated-only error below is unchanged and only reached when
    # there isn't enough.
    real = _real_efficiency_for_car(user_id, str(payload.car_id))
    real_interval_count = real["interval_count"] if real else 0
    if (
        real
        and real_interval_count >= MIN_INTERVALS_FOR_ESTIMATE
        and real["distance_km"] >= MIN_DISTANCE_KM_FOR_ESTIMATE
    ):
        fuel_efficiency = real["km_per_liter"]
        efficiency_source = "real"
    else:
        fuel_efficiency = car_data.get("fuel_efficiency")
        if not fuel_efficiency or fuel_efficiency <= 0:
            raise HTTPException(
                status_code=400,
                detail=(
                    "This car doesn't have a fuel efficiency (km/L) set yet. "
                    "Add it on the Car Profile page first."
                ),
            )
        fuel_efficiency = float(fuel_efficiency)
        efficiency_source = "rated"

    price_info = None
    if payload.fuel_price_per_liter_lbp is not None:
        fuel_price = payload.fuel_price_per_liter_lbp
    else:
        price_bucket = _price_bucket_for_car_fuel_type(
            car_data.get("fuel_type") or "", car_data.get("preferred_fuel_grade")
        )
        if price_bucket is None:
            raise HTTPException(
                status_code=400,
                detail=(
                    "Fuel cost estimation isn't available for electric "
                    "vehicles. Enter a fuel price manually if you'd like "
                    "an estimate anyway."
                ),
            )
        try:
            prices, details = read_price_snapshot()
            if price_bucket not in prices:
                raise FuelPriceError("This fuel grade is unavailable. Enter its price in Advanced options.")
            fuel_price = prices[price_bucket]
            price_info = details.get(price_bucket)
        except FuelPriceError as error:
            raise HTTPException(status_code=503, detail=str(error)) from error

    # Last step before the paid Google call, so a request refused above
    # (no km/L, electric car, no fuel price) never uses up the allowance.
    try:
        enforce_usage(user_id, TRIP_ESTIMATE_FEATURE)
    except UsageLimitExceeded as error:
        raise HTTPException(status_code=429, detail=str(error)) from error
    except UsageCheckFailed as error:
        logger.exception("Trip estimate usage-limit check failed: %s", error)
        raise HTTPException(status_code=503, detail=USAGE_CHECK_FAILED_MESSAGE) from error

    # PLAN-11: a bad address is the user's to fix (400, today's wording); an
    # outage is not (503). An outage here still counts as one use today.
    try:
        route = get_route_summary(payload.origin, payload.destination)
    except GoogleMapsError as error:
        if error.user_fault:
            raise HTTPException(status_code=400, detail=str(error)) from error
        raise HTTPException(status_code=503, detail=MAPS_UNAVAILABLE_MESSAGE) from error

    liters_needed = route["distance_km"] / fuel_efficiency
    estimated_cost_lbp = round(liters_needed * fuel_price, 0)

    effective_efficiency = _traffic_adjusted_efficiency(
        fuel_efficiency, route["duration_min"], route["duration_in_traffic_min"]
    )
    liters_needed_current_traffic = route["distance_km"] / effective_efficiency
    estimated_cost_current_traffic_lbp = round(
        liters_needed_current_traffic * fuel_price, 0
    )

    trip_row = {
        "user_id": user_id,
        "car_id": str(payload.car_id),
        "origin": payload.origin,
        "destination": payload.destination,
        "distance_km": route["distance_km"],
        "estimated_duration_min": route["duration_min"],
        "traffic_duration_min": route["duration_in_traffic_min"],
        "fuel_price_used": fuel_price,
        "estimated_cost": estimated_cost_lbp,
    }
    inserted = supabase.table("trips").insert(trip_row).execute()

    return {
        "id": inserted.data[0]["id"],
        "distance_km": route["distance_km"],
        "duration_min": route["duration_min"],
        "duration_in_traffic_min": route["duration_in_traffic_min"],
        "fuel_price_used_lbp": fuel_price,
        "price_info": price_info,
        "estimated_cost_lbp": estimated_cost_lbp,
        "estimated_cost_usd": lbp_to_usd(estimated_cost_lbp),
        "estimated_cost_current_traffic_lbp": estimated_cost_current_traffic_lbp,
        "estimated_cost_current_traffic_usd": lbp_to_usd(
            estimated_cost_current_traffic_lbp
        ),
        "route_polyline": route.get("route_polyline"),
        "efficiency_source": efficiency_source,
        "efficiency_km_per_l": fuel_efficiency,
        "real_interval_count": real_interval_count,
    }
