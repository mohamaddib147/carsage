"""Measure only complete full-to-full spans, matching frontend/src/lib/odometer.js."""

import math
from typing import Any

MIN_PLAUSIBLE_KM_PER_L = 2.0
MAX_PLAUSIBLE_KM_PER_L = 40.0

# Trip Planner trusts the real average only once it rests on at least this many
# complete full-to-full intervals AND this many km of
# measured driving; below either floor it keeps using the car's rated fuel_efficiency.
MIN_INTERVALS_FOR_ESTIMATE = 3
MIN_DISTANCE_KM_FOR_ESTIMATE = 500.0


def _number(value: Any) -> float | None:
    """A finite float from a DB value (int, float or numeric string), else None.

    bool is refused explicitly: it is an int subclass in Python, and True must
    never read as an odometer of 1 km.
    """
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _chronological(rows: list[dict]) -> list[dict]:
    """Oldest fill-up first: by date, then by when it was logged (same-day ties)."""
    return sorted(
        rows,
        key=lambda row: (str(row.get("filled_at") or ""), str(row.get("created_at") or "")),
    )


def valid_intervals(rows: list[dict]) -> list[tuple[float, float]]:
    """
    The usable (distance_km, liters) steps between consecutive fill-ups.

    Each step pairs two adjacent fill-ups (date order) and contributes the distance
    between their readings and the LATER fill-up's liters (the first fill-up of any
    run is only ever a `previous`, so its liters are never counted -- this is the
    "exclude the first fill-up's liters" rule). A step that breaks a run (see the
    module docstring) is simply left out, which also starts the next run.

    Args:
        rows: one car's `fuel_logs` rows, in any order, each with filled_at,
            created_at, liters and odometer_km (which may be None).

    Returns:
        A list of (distance_km, liters) pairs, oldest first; empty when no
        step qualifies.
    """
    intervals: list[tuple[float, float]] = []
    ordered = _chronological(rows)
    for previous, current in zip(ordered, ordered[1:]):
        start = _number(previous.get("odometer_km"))
        end = _number(current.get("odometer_km"))
        liters = _number(current.get("liters"))
        if start is None or end is None or liters is None or liters <= 0:
            continue
        distance = end - start
        if distance <= 0:
            continue
        if not MIN_PLAUSIBLE_KM_PER_L <= distance / liters <= MAX_PLAUSIBLE_KM_PER_L:
            continue
        intervals.append((distance, liters))
    return intervals



def real_efficiency(rows: list[dict]) -> dict | None:
    """Aggregate measured distance and fuel before dividing. A top-up needs no reading."""
    start = None
    volume = distance = total = 0.0
    count = 0
    for row in _chronological(rows):
        liters = _number(row.get("liters"))
        if liters is None or liters <= 0:
            start = None
        elif start is not None:
            volume += liters
        if row.get("full_tank") is not True:
            continue
        end = _number(row.get("odometer_km"))
        if end is None or end <= 0:
            start = None
            continue
        if start is not None and volume > 0:
            km = end - start
            if MIN_PLAUSIBLE_KM_PER_L <= km / volume <= MAX_PLAUSIBLE_KM_PER_L:
                distance += km
                total += volume
                count += 1
        start, volume = end, 0.0
    if not count:
        return None
    return {"km_per_liter": distance / total, "interval_count": count, "distance_km": distance}
