# POST /expenses/scan-receipt: reads a photo of a receipt (the total, its currency and
# the date) through Gemini vision to prefill the Add an expense form. Nothing is saved:
# the user reviews the fields and submits. The photo is read for this one request and
# never stored. Same shared daily "camera" allowance, fail-closed limit check and image
# validation as the Fuel Log's scans (routers/fuel_camera.py).

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel

from app.auth import get_current_user_id
from app.routers.fuel_camera import enforce_camera_usage, read_and_validate_upload
from app.services.image_validation import InvalidImage, validate_and_sanitize_image
from app.services.llm_client import LLMError, extract_receipt_fields

router = APIRouter(
    prefix="/expenses",
    tags=["expenses"],
    dependencies=[Depends(get_current_user_id)],
)


class ScanReceiptResponse(BaseModel):
    readable: bool
    amount: float | None
    currency: str | None
    # YYYY-MM-DD
    date: str | None


@router.post("/scan-receipt", response_model=ScanReceiptResponse)
async def scan_receipt_endpoint(
    file: UploadFile = File(...),
    user_id: str = Depends(get_current_user_id),
):
    """Reads a receipt photo and returns whatever of amount/currency/date could be
    extracted (a field that can't be made out is null)."""
    image_bytes = await read_and_validate_upload(file)
    enforce_camera_usage(user_id)

    try:
        sanitized_bytes, mime_type = validate_and_sanitize_image(image_bytes)
    except InvalidImage as error:
        raise HTTPException(status_code=422, detail=str(error)) from error

    try:
        return extract_receipt_fields(sanitized_bytes, mime_type)
    except LLMError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
