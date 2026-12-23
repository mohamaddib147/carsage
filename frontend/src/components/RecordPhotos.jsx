// Step 3: the photos of one maintenance completion or the receipts of one expense (up to 3
// of either). Collapsed by default: nothing is fetched and no image loads until
// the user opens it, so a long history or expense list never pulls full-size
// photos. Each photo is shown in an <img> from a signed URL that expires after
// about 5 minutes (lib/recordPhotos.js); a row whose file is missing shows a
// "Photo missing" placeholder. Photos are stored only, never sent anywhere else.

import { useEffect, useRef, useState } from "react";
import {
  addPhoto,
  deletePhoto,
  firstFreeSlot,
  getPhotoUrl,
  listPhotos,
  MAX_MAINTENANCE_PHOTOS,
  PHOTO_ERRORS,
} from "../lib/recordPhotos.js";
import { getPhotoFileError } from "../lib/photoReencode.js";
import { t } from "../i18n/index.js";

/**
 * A toggle that opens the photos of one record, where they can be viewed, added (up to 3) and removed.
 *
 * @param {{ kind: "maintenance" | "receipt", parentId: string, userId: string, label: string }} props
 *   `label` names what the photos belong to, for the buttons' accessible names.
 * @returns {JSX.Element}
 */
function RecordPhotos({ kind, parentId, userId, label }) {
  const isReceipt = kind === "receipt";
  const max = MAX_MAINTENANCE_PHOTOS;
  const noun = isReceipt ? t("Receipts") : t("Photos");

  const [open, setOpen] = useState(false);
  // null = not loaded yet.
  const [photos, setPhotos] = useState(null);
  const [urls, setUrls] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef(null);
  const inputId = `photo-${kind}-${parentId}`;

  useEffect(() => {
    if (!open || photos !== null) return undefined;
    let cancelled = false;
    listPhotos(kind, parentId)
      .then((rows) => {
        if (!cancelled) setPhotos(rows);
      })
      .catch(() => {
        // `photos` stays null: a failed load is not an empty record, and reopening loads again.
        if (!cancelled) setError(t`Could not load the ${kind === "receipt" ? "receipts" : "photos"}. Close and reopen to try again.`);
      });
    return () => {
      cancelled = true;
    };
  }, [open, photos, kind, parentId]);

  useEffect(() => {
    if (!photos) return undefined;
    let cancelled = false;
    for (const photo of photos) {
      if (photo.id in urls) continue;
      getPhotoUrl(photo.storage_path).then((url) => {
        if (!cancelled) setUrls((previous) => ({ ...previous, [photo.id]: url }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [photos, urls]);

  async function handleFile(event) {
    const file = event.target.files?.[0];
    if (inputRef.current) inputRef.current.value = "";
    if (!file) return;
    setError("");
    const clientError = getPhotoFileError(file);
    if (clientError) {
      setError(clientError);
      return;
    }
    setBusy(true);
    try {
      const slot = isReceipt ? undefined : firstFreeSlot(photos ?? []);
      const added = await addPhoto(kind, { userId, parentId, slot, file });
      setPhotos((previous) => [...(previous ?? []), added]);
    } catch (caught) {
      const known = Object.values(PHOTO_ERRORS).includes(caught?.message);
      setError(known ? caught.message : PHOTO_ERRORS.failed);
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(photo) {
    setError("");
    setBusy(true);
    try {
      await deletePhoto(kind, photo);
      setPhotos((previous) => previous.filter((row) => row.id !== photo.id));
    } catch {
      setError(t("Could not remove the photo. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  const count = photos?.length ?? 0;
  const attachReceipt = count === 0 ? t("Attach a receipt") : t("Attach another receipt");
  return (
    <div className="attached-photos">
      <button
        type="button"
        className="maintenance-link-btn"
        aria-expanded={open}
        aria-label={t`${open ? t("Hide") : t("Show")} ${noun.toLowerCase()} for ${label}`}
        onClick={() => {
          if (photos === null) setError("");
          setOpen((previous) => !previous);
        }}
      >
        {open ? t`Hide ${noun.toLowerCase()}` : noun}
      </button>
      {open && (
        <div className="attached-photos__panel">
          {photos === null ? (
            !error && <p className="form-hint">{t("Loading...")}</p>
          ) : (
            <>
              {count === 0 && <p className="form-hint">{isReceipt ? t("No receipt attached.") : t("No photos yet.")}</p>}
              <ul className="attached-photos__list">
                {photos.map((photo, index) => (
                  <li key={photo.id} className="attached-photos__item">
                    {photo.id in urls && urls[photo.id] === null ? (
                      <span className="attached-photos__missing" role="img" aria-label={t("Photo missing")}>
                        {t("Photo missing")}
                      </span>
                    ) : urls[photo.id] ? (
                      <img
                        className="attached-photos__img"
                        src={urls[photo.id]}
                        alt={isReceipt ? (count === 1 ? t`Receipt for ${label}` : t`Receipt ${index + 1} for ${label}`) : t`Photo ${index + 1} for ${label}`}
                        onError={() => setUrls((previous) => ({ ...previous, [photo.id]: null }))}
                      />
                    ) : (
                      <span className="attached-photos__missing">{t("Loading...")}</span>
                    )}
                    <button
                      type="button"
                      className="maintenance-link-btn maintenance-link-btn--danger"
                      disabled={busy}
                      aria-label={isReceipt ? (count === 1 ? t`Remove the receipt for ${label}` : t`Remove receipt ${index + 1} for ${label}`) : t`Remove photo ${index + 1} for ${label}`}
                      onClick={() => handleRemove(photo)}
                    >
                      {t("Remove")}
                    </button>
                  </li>
                ))}
              </ul>
              {count < max && (
                <>
                  <label className="maintenance-link-btn attached-photos__add" htmlFor={inputId}>
                    {busy ? t("Saving...") : isReceipt ? attachReceipt : t("Add a photo")}
                  </label>
                  <input
                    id={inputId}
                    ref={inputRef}
                    className="sr-only"
                    type="file"
                    accept="image/*"
                    disabled={busy}
                    aria-label={isReceipt ? t`${attachReceipt} for ${label}` : t`Add a photo for ${label}`}
                    onChange={handleFile}
                  />
                </>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="auth-form__error">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export default RecordPhotos;
