# Health-check endpoint — confirms the API is up and can reach the
# Supabase Postgres database via the service key.

from fastapi import APIRouter

from app.services.fuel_prices import FUEL_TYPES, read_price_snapshot
from app.supabase_client import supabase

router = APIRouter()


@router.get("/health")
def get_health(fuel: bool = False):
    """
    Reports whether the API is running and whether it can reach the
    database. Never surfaces the underlying error detail to the client —
    only a generic status — to avoid leaking connection info.
    """
    db_status = "connected"
    try:
        supabase.table("profiles").select("id").limit(1).execute()
    except Exception:
        db_status = "unreachable"

    result = {"status": "ok", "database": db_status}
    if fuel:
        try:
            _, details = read_price_snapshot()
            current = all(grade in details and not details[grade]["stale"] for grade in FUEL_TYPES)
            result["fuel"] = "current" if current else "stale"
        except Exception:
            result["fuel"] = "unavailable"
    return result
