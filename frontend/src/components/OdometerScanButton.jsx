// The "Scan odometer" button for a km field outside the Fuel Log (Maintenance's Mark as done form and its item
// form): ScanButton.jsx with the odometer reader (POST /fuel-log/scan-odometer) and its wording.

import ScanButton from "./ScanButton.jsx";
import { t } from "../i18n/index.js";

/**
 * @param {{ id: string, label?: string, onReading: (km: string) => void }} props
 *   `id` is unique per button on the page; `label` names what the reading is for (used in the control's
 *   accessible name); `onReading` gets the km as raw digits.
 * @returns {JSX.Element}
 */
function OdometerScanButton({ id, label, onReading }) {
  return (
    <ScanButton
      id={id}
      label={label}
      path="/fuel-log/scan-odometer"
      text={t("Scan odometer")}
      busyText={t("Reading odometer photo...")}
      unreadable={t("Couldn't read that as an odometer display. Try a clearer photo, or enter it manually.")}
      onResult={(result) => {
        if (result.odometer_km == null) return false;
        onReading(String(result.odometer_km));
        return true;
      }}
    />
  );
}

export default OdometerScanButton;
