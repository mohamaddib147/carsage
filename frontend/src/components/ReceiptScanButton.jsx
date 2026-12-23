// The "Scan a receipt" button on the Add an expense form: ScanButton.jsx with the receipt reader
// (POST /expenses/scan-receipt) and its wording. The scanned photo is not attached to the expense: attached
// receipts are never sent to Google (components/PendingPhotos.jsx), so the two stay separate actions.

import ScanButton from "./ScanButton.jsx";
import { t } from "../i18n/index.js";

/**
 * @param {{ id: string, onReceipt: (fields: { amount: string | null, currency: "USD" | "LBP" | null,
 *   date: string | null }) => void }} props `onReceipt` gets what was read, at least an amount or a date.
 * @returns {JSX.Element}
 */
function ReceiptScanButton({ id, onReceipt }) {
  return (
    <ScanButton
      id={id}
      path="/expenses/scan-receipt"
      text={t("Scan a receipt")}
      busyText={t("Reading receipt photo...")}
      unreadable={t("Couldn't read an amount or a date in that photo. Try a clearer photo, or enter them manually.")}
      onResult={({ amount, currency, date }) => {
        if (amount == null && !date) return false;
        onReceipt({ amount: amount == null ? null : String(amount), currency: amount == null ? null : currency, date });
        return true;
      }}
    />
  );
}

export default ReceiptScanButton;
