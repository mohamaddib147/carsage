// A small scan button for a form field outside the Fuel Log (the odometer on Maintenance, a receipt on Expenses):
// sends one photo to a backend reader (shared daily camera cap) and hands the reply to `onResult`, so the page FILLS
// the form for the user to review. It never saves anything. The photo is resized in the browser first
// (lib/scanPhoto.js), read for that one request, and kept by nobody. The Google free-tier notice sits right under
// the button. OdometerScanButton.jsx and ReceiptScanButton.jsx hold the wording for each use.

import { useEffect, useRef, useState } from "react";
import { useAuth } from "../auth/useAuth.js";
import { describeApiFetchError } from "../lib/limits.js";
import { GEMINI_PRIVACY_NOTICE } from "../lib/geminiPrivacyNotice.js";
import { getPhotoFileError } from "../lib/photoReencode.js";
import { scanPhoto } from "../lib/scanPhoto.js";
import { t } from "../i18n/index.js";

/**
 * The scan button, its status and error lines, and the Google notice. The file input's accessible name starts with
 * the visible words (WCAG 2.5.3) and it points at the notice (aria-describedby).
 * @param {{ id: string, path: string, text: string, label?: string, busyText: string, unreadable: string,
 *   onResult: (result: object) => boolean }} props
 *   `id` is unique per button on the page; `path` is the scan endpoint; `text` is the button's words; `label` names
 *   what it is for (accessible name only); `busyText` is announced while reading; `onResult` gets a readable reply
 *   and returns false when it held nothing usable, which shows `unreadable`.
 * @returns {JSX.Element}
 */
function ScanButton({ id, path, text, label = "", busyText, unreadable, onResult }) {
  const { session } = useAuth();
  const inputRef = useRef(null);
  const mountedRef = useRef(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

    setLoading(true);
    try {
      const result = await scanPhoto(path, file, session?.access_token);
      if (!mountedRef.current) return;
      if (!result.readable || !onResult(result)) setError(unreadable);
    } catch (caught) {
      if (mountedRef.current) setError(describeApiFetchError(caught));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }

  return (
    <div className="odometer-scan">
      <label className="maintenance-link-btn odometer-scan__btn" htmlFor={id}>
        {loading ? t("Reading...") : text}
      </label>
      <input
        id={id}
        ref={inputRef}
        className="sr-only"
        type="file"
        accept="image/*"
        capture="environment"
        disabled={loading}
        aria-label={label ? t`${text} for ${label}` : text}
        aria-describedby={`${id}-notice`}
        onChange={handleFile}
      />
      {loading && (
        <p role="status" className="form-hint">
          {busyText}
        </p>
      )}
      {error && (
        <p role="alert" className="auth-form__error">
          {error}
        </p>
      )}
      <p id={`${id}-notice`} className="camera-privacy-note odometer-scan__note">{GEMINI_PRIVACY_NOTICE}</p>
    </div>
  );
}

export default ScanButton;
