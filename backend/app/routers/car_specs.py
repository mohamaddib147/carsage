# GET /cars/spec-suggestions: best-effort autofill for Car Onboarding
# (CAR-34) — looks up make/model/year against NHTSA vPIC + API Ninjas +
# fueleconomy.gov (plus an auto-data.net lookup / AI estimate for tank capacity) and returns
# whatever specs are available. Requires a logged-in caller (CAR-24: it
# was public, which let anyone burn the NHTSA / API Ninjas / LLM quotas and
# trigger the auto-data.net lookup), and never errors even if the lookups fail —
# callers should treat every field as optional and fall back to manual
# entry.
#
# Each lookup counts against the caller's daily 'spec_lookup' cap
# (api_limits, app/services/usage_limiter.py). It FAILS OPEN: a limit hit or
# a broken usage counter both return empty suggestions (still a 200, never
# an error) and skip the paid lookups, so the cap can never block Car
# Onboarding — the user just types the specs in.

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel

from app.auth import get_current_user_id
from app.services.usage_limiter import UsageCheckFailed, UsageLimitExceeded, enforce_usage
from app.services.vehicle_lookup import get_spec_suggestions
from app.validation import MAX_CAR_YEAR, MAX_MAKE_MODEL_CHARS, MIN_CAR_YEAR

logger = logging.getLogger(__name__)

SPEC_LOOKUP_FEATURE = "spec_lookup"
# What a lookup that found nothing returns; the onboarding form fills nothing.
NO_SUGGESTIONS = {
    "vehicle_confirmed": False,
    "engine_type": None,
    "fuel_efficiency": None,
    "cylinders": None,
    "drivetrain": None,
    "transmission": None,
}

# CAR-24: authentication is required for EVERY route on this router, declared
# once at the router level (`dependencies=[...]`) so an endpoint added later is
# protected by default instead of relying on someone remembering to add it.
# The caller's Supabase JWT is verified server-side (app/auth.py) before any
# handler — or request-body validation — runs. Only /health is public.
router = APIRouter(
    prefix="/cars",
    tags=["cars"],
    dependencies=[Depends(get_current_user_id)],
)


class SpecSuggestionsResponse(BaseModel):
    vehicle_confirmed: bool
    engine_type: str | None
    fuel_efficiency: float | None
    cylinders: int | None
    drivetrain: str | None
    transmission: str | None
    fuel_tank_capacity_liters: float | None = None
    # Where the tank capacity came from: "api_ninjas", "auto_data" (spec
    # sheet lookup), "ai_estimate" (a guess, UI asks the user to verify), or
    # None when there is no tank value.
    fuel_tank_capacity_source: str | None = None


@router.get("/spec-suggestions", response_model=SpecSuggestionsResponse)
def get_spec_suggestions_endpoint(
    # CAR-23: bounded, non-blank (pattern needs at least one non-space
    # character) and a sane year — these values end up in outbound URLs.
    make: Annotated[str, Query(min_length=1, max_length=MAX_MAKE_MODEL_CHARS, pattern=r"\S")],
    model: Annotated[str, Query(min_length=1, max_length=MAX_MAKE_MODEL_CHARS, pattern=r"\S")],
    year: Annotated[int, Query(ge=MIN_CAR_YEAR, le=MAX_CAR_YEAR)],
    user_id: str = Depends(get_current_user_id),
):
    """
    Looks up autofill suggestions for a car's specs given make/model/year.
    Always returns 200 with best-effort data (fields None where unknown),
    since this is a convenience lookup a failed/absent match must never
    block Car Onboarding. Counts one use of the caller's daily
    'spec_lookup' allowance first; past the cap, or if the usage counter
    is unreachable, it returns empty suggestions without looking anything
    up (fail open, see the module header).

    Args:
        make: the car's make, 1-60 characters, not blank.
        model: the car's model, 1-60 characters, not blank.
        year: the model year, MIN_CAR_YEAR to MAX_CAR_YEAR.
        user_id: the authenticated caller, from the verified JWT (the same
            dependency the router already runs, cached per request).

    Returns:
        A SpecSuggestionsResponse-shaped dict; every field but
        vehicle_confirmed may be None.
    """
    try:
        enforce_usage(user_id, SPEC_LOOKUP_FEATURE)
    except UsageLimitExceeded:
        return NO_SUGGESTIONS
    except UsageCheckFailed as error:
        logger.exception("Spec lookup usage-limit check failed; skipping the lookup: %s", error)
        return NO_SUGGESTIONS
    return get_spec_suggestions(make, model, year)

