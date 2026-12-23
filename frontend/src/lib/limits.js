// Client-side input limits and validators (CAR-23), shared by Sign Up, Car
// Onboarding, Car Profile and the Trip Planner. They exist for fast, friendly
// feedback only — the SAME limits are enforced by the server and can't be
// skipped: the FastAPI backend (backend/app/validation.py) and the database
// CHECK constraints (docs/db_migrations/). Change all three together.
// Also home of the plain-language error messages (CAR-25) — see below.

import { t } from "../i18n/index.js";

export const LIMITS = {
  // cars text columns
  MAKE_MODEL: 60,
  ENGINE_TYPE: 60,
  DRIVETRAIN: 60,
  TRANSMISSION: 60,
  LICENSE_PLATE: 20,
  VIN: 32,
  // cars numbers
  MAX_FUEL_EFFICIENCY: 100, // km/L
  MIN_CYLINDERS: 1,
  MAX_CYLINDERS: 16,
  // trips
  PLACE: 300,
  MAX_FUEL_PRICE_LBP: 10_000_000,
  // fuel_logs (CAR-53): one fill-up is at most the largest tank the app allows
  MAX_FILL_LITERS: 200,
  MAX_FILL_COST: 1_000_000_000_000,
  MIN_FILL_DATE: "2000-01-01",
  // CAR-61: fuel_logs.odometer_km is whole km, 1 to 2,000,000 (the CHECK
  // fuel_logs_odometer_km_range_check, docs/db_migrations/2026-10-19_car61_*).
  MAX_ODOMETER_KM: 2_000_000,
  // CAR-62: maintenance_items / maintenance_records CHECK constraints
  // (docs/db_migrations/2026-10-19_car62_maintenance_tracking.sql).
  MAINTENANCE_NAME: 60,
  MAINTENANCE_NOTES: 500,
  MIN_INTERVAL_KM: 100,
  MAX_INTERVAL_KM: 200_000,
  MIN_INTERVAL_MONTHS: 1,
  MAX_INTERVAL_MONTHS: 120,
  MIN_MAINTENANCE_DATE: "2000-01-01",
  // CAR-64: car_expenses.note (car_expenses_note_length_check). The amount shares
  // MAX_FILL_COST with fuel_logs (the same 1e12 CHECK).
  EXPENSE_NOTE: 300,
  // sign up (Supabase Auth enforces 6+; bcrypt only uses the first 72 bytes)
  EMAIL: 254,
  PASSWORD_MIN: 6,
  PASSWORD_MAX: 72,
};

/**
 * @param {string | null | undefined} value
 * @param {number} max
 * @param {string} label - e.g. "Engine type"
 * @returns {string} an error message, or "" if within the limit.
 */
export function getLengthError(value, max, label) {
  return (value ?? "").trim().length > max
    ? t`${label} must be ${max} characters or fewer.`
    : "";
}

/**
 * Optional fuel efficiency in km/L: blank is fine, otherwise 0 < value <= 100.
 * @param {string | number | null | undefined} value
 * @returns {string}
 */
export function getFuelEfficiencyError(value) {
  if (value == null || String(value).trim() === "") return "";
  const number = Number(value);
  return Number.isFinite(number) && number > 0 && number <= LIMITS.MAX_FUEL_EFFICIENCY
    ? ""
    : t`Fuel efficiency must be between 0 and ${LIMITS.MAX_FUEL_EFFICIENCY} km/L.`;
}

/**
 * Optional cylinder count: blank is fine, otherwise a whole number 1-16.
 * @param {string | number | null | undefined} value
 * @returns {string}
 */
export function getCylindersError(value) {
  if (value == null || String(value).trim() === "") return "";
  const number = Number(value);
  return Number.isInteger(number) &&
    number >= LIMITS.MIN_CYLINDERS &&
    number <= LIMITS.MAX_CYLINDERS
    ? ""
    : t`Cylinders must be a whole number between ${LIMITS.MIN_CYLINDERS} and ${LIMITS.MAX_CYLINDERS}.`;
}

/**
 * The Trip Planner's optional fuel price override (raw digits, LBP per liter):
 * blank is fine (the current default is used), otherwise 1-10,000,000.
 * @param {string | number | null | undefined} value
 * @returns {string}
 */
export function getFuelPriceError(value) {
  if (value == null || String(value).trim() === "") return "";
  const number = Number(value);
  return Number.isFinite(number) && number >= 1 && number <= LIMITS.MAX_FUEL_PRICE_LBP
    ? ""
    : t`Fuel price must be between 1 and ${LIMITS.MAX_FUEL_PRICE_LBP.toLocaleString()} LBP per liter.`;
}

/** A VIN: exactly 17 letters and digits, never I, O or Q (they are left out of real VINs so they cannot be mistaken for 1 and 0). */
export const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/i;

/** The length of a VIN; the car forms cut the VIN field to this (the database allows up to 32, LIMITS.VIN). */
export const VIN_LENGTH = 17;

/**
 * Optional VIN: blank is fine, otherwise 17 letters and digits with no I, O or Q, in either case. The database only
 * limits the length (32); this is the real rule, checked in the car forms because the browser writes cars straight
 * to Supabase (the backend has no car endpoint).
 * @param {string | null | undefined} value
 * @returns {string} an error message, or "" when blank or valid.
 */
export function getVinError(value) {
  const vin = (value ?? "").trim();
  if (vin === "" || VIN_PATTERN.test(vin)) return "";
  return t("VIN must be 17 letters and digits, with no I, O or Q, or left empty.");
}

/**
 * Cleans a VIN input after any change (typing, paste, drop, keyboard suggestion, autofill): removes whitespace. A result
 * over VIN_LENGTH is refused if the field already held VIN_LENGTH characters, because cutting it would silently push
 * characters off the end and could leave a different VIN that still passes getVinError; otherwise it is cut. The input
 * has no maxLength, which the browser would apply before the whitespace is removed. The field and caret are written only
 * when the result differs from what is in the field, so ordinary typing (and a phone keyboard) is left alone.
 * @param {HTMLInputElement} input
 * @param {string} previous the field's value before this change.
 * @returns {string} the field's new value: the cleaned one, or `previous` when the change is refused.
 */
export function cleanVinInput(input, previous) {
  const { value, selectionStart, selectionEnd } = input;
  let vin = value.replace(/\s/g, "");
  let caret;
  if (vin.length > VIN_LENGTH && previous.length === VIN_LENGTH) {
    vin = previous;
    // Back by what the change added: where the caret (or the end of the replaced selection) was before it.
    caret = Math.max(0, selectionEnd - (value.length - previous.length));
  } else {
    vin = vin.slice(0, VIN_LENGTH);
    caret = value.slice(0, selectionStart).replace(/\s/g, "").length;
  }
  if (vin !== value) {
    // setSelectionRange clamps a position past the end, so a caret in the cut-off part lands at the end.
    input.value = vin;
    input.setSelectionRange(caret, caret);
  }
  return vin;
}

/**
 * Length / range errors for a car form's optional fields and its make and
 * model (required-ness is checked by each form itself).
 * @param {{ make?: string, model?: string, engineType?: string, drivetrain?: string,
 *   transmission?: string, licensePlate?: string, vin?: string,
 *   fuelEfficiency?: string, cylinders?: string }} values
 * @returns {Record<string, string>} field name (camelCase) -> message.
 */
export function getCarFieldErrors(values) {
  const errors = {};
  const lengthChecks = [
    ["make", LIMITS.MAKE_MODEL, t("Make")],
    ["model", LIMITS.MAKE_MODEL, t("Model")],
    ["engineType", LIMITS.ENGINE_TYPE, t("Engine type")],
    ["drivetrain", LIMITS.DRIVETRAIN, t("Drivetrain")],
    ["transmission", LIMITS.TRANSMISSION, t("Transmission")],
    ["licensePlate", LIMITS.LICENSE_PLATE, t("License plate")],
    ["vin", LIMITS.VIN, "VIN"],
  ];
  for (const [field, max, label] of lengthChecks) {
    const message = getLengthError(values[field], max, label);
    if (message) errors[field] = message;
  }
  // The length message (over 32) wins; the pattern is only checked for a VIN that is not too long.
  if (!errors.vin) {
    const vinError = getVinError(values.vin);
    if (vinError) errors.vin = vinError;
  }

  const efficiencyError = getFuelEfficiencyError(values.fuelEfficiency);
  if (efficiencyError) errors.fuelEfficiency = efficiencyError;
  const cylindersError = getCylindersError(values.cylinders);
  if (cylindersError) errors.cylinders = cylindersError;
  return errors;
}

// ---------------------------------------------------------------------------
// User-facing error text (CAR-25). Errors from Supabase (database or Auth) carry
// technical wording — table and constraint names, "row-level security policy",
// "JWT expired", "Database error saving new user". None of that is shown: each
// error is CLASSIFIED (by its code, or by pattern-matching its message) and
// replaced with a fixed plain-language sentence. An error nobody has classified
// gets a generic one — the raw text is never displayed.
// ---------------------------------------------------------------------------

export const NETWORK_ERROR_MESSAGE = t("Could not reach the server. Check your connection and try again.");
export const SESSION_EXPIRED_MESSAGE = t("Your session has expired. Please log in again.");
export const PERMISSION_ERROR_MESSAGE = t("You don't have permission to do that.");
export const GENERIC_SAVE_ERROR = t("Could not save. Please try again.");
export const GENERIC_ERROR_MESSAGE = t("Something went wrong. Please try again.");

/**
 * A user-facing message for a failed apiFetch call (CAR-57). apiFetch's own
 * contract (lib/apiClient.js) guarantees its thrown Error's message is
 * already either a fixed friendly sentence or a plain-text detail the
 * backend itself wrote, never raw Supabase/provider text, so it's safe to
 * show directly. A named pass-through rather than reading error.message
 * inline, so it reads as "this error's source is apiFetch" wherever it's
 * used, and so noRawErrorText.test.js's regression guard (which flags a
 * caught error's raw .message going straight into a setXError call) never
 * has to special-case a page that also has other, unsanitized error
 * sources — AIAdvisorPage gets an easier whole-file exemption because
 * apiFetch is its ONLY error source; Car Onboarding, Fuel Log and (since
 * PLAN-06) Trip Planner also use Supabase directly, so this documents the
 * same trust boundary at just the apiFetch call sites instead.
 * @param {{ message?: string } | null | undefined} error
 * @returns {string}
 */
export function describeApiFetchError(error) {
  return error?.message || GENERIC_ERROR_MESSAGE;
}

/** True for a request that never got an answer (offline, DNS, server down). */
function isNetworkFailure(error) {
  const text = `${error?.name ?? ""} ${error?.message ?? ""}`;
  return /failed to fetch|networkerror|network request failed|load failed|retryablefetch/i.test(text);
}

/**
 * A user-facing message for a failed database action (save, delete, ...) that
 * covers the causes shared by every action: no network, an ended session, no
 * permission. Anything else gets the caller's `fallback`, never the raw text.
 * @param {{ code?: string, message?: string, name?: string } | null | undefined} error
 * @param {string} [fallback] - what to show for an unclassified error
 * @returns {string}
 */
export function describeActionError(error, fallback = GENERIC_SAVE_ERROR) {
  const code = String(error?.code ?? "");
  const message = String(error?.message ?? "");
  if (isNetworkFailure(error)) return NETWORK_ERROR_MESSAGE;
  if (code === "PGRST301" || code === "PGRST303" || /jwt/i.test(message)) {
    return SESSION_EXPIRED_MESSAGE;
  }
  // 42501 = insufficient privilege; it is also what a row-level security
  // rejection is reported as.
  if (code === "42501") return PERMISSION_ERROR_MESSAGE;
  return fallback;
}

/**
 * A user-facing message for a failed save. A database rule violation (Postgres
 * class 23: check / not-null / etc.) is described in plain words instead of
 * leaking the constraint name; every other error goes through
 * `describeActionError`, so its raw text is never shown.
 * @param {{ code?: string, message?: string } | null | undefined} error
 * @returns {string}
 */
export function describeSaveError(error) {
  const code = String(error?.code ?? "");
  if (code === "23514") {
    return t("Some values are outside the allowed range or length. Please check the form and try again.");
  }
  if (code.startsWith("23")) {
    return t("Some required information is missing or invalid. Please check the form and try again.");
  }
  return describeActionError(error, GENERIC_SAVE_ERROR);
}

const RATE_LIMIT_MESSAGE = t("Too many attempts. Please wait a moment and try again.");

// Supabase Auth error codes (supabase-js exposes `error.code`) -> plain wording.
// The two most common keep GoTrue's own familiar phrasing.
const AUTH_MESSAGES_BY_CODE = {
  invalid_credentials: t("Invalid login credentials"),
  user_already_exists: t("User already registered"),
  email_exists: t("User already registered"),
  email_not_confirmed: t("Email not confirmed. Check your inbox for the confirmation link."),
  weak_password: t("That password is too weak or too easy to guess. Please choose a stronger one."),
  over_email_send_rate_limit: RATE_LIMIT_MESSAGE,
  over_request_rate_limit: RATE_LIMIT_MESSAGE,
  email_address_invalid: t("Please enter a valid email address."),
  validation_failed: t("Please check your email and password and try again."),
};

// Older responses carry no code, only a message. These exact GoTrue messages
// are written for end users and safe to show; matched by prefix, lower-cased.
const SAFE_AUTH_MESSAGE_PREFIXES = [
  "invalid login credentials",
  "user already registered",
  "email not confirmed",
  "password should be at least",
  "unable to validate email address",
  "signup requires a valid password",
];

/**
 * A user-facing message for a failed Sign Up / Log In. Known, user-meant
 * Supabase Auth messages are kept; everything else (including server-side
 * wording such as "Database error saving new user") becomes a generic sentence.
 * @param {{ code?: string, message?: string, name?: string } | null | undefined} error
 * @returns {string}
 */
export function describeAuthError(error) {
  if (isNetworkFailure(error)) return NETWORK_ERROR_MESSAGE;
  const byCode = AUTH_MESSAGES_BY_CODE[String(error?.code ?? "")];
  if (byCode) return byCode;
  const message = String(error?.message ?? "");
  if (SAFE_AUTH_MESSAGE_PREFIXES.some((prefix) => message.toLowerCase().startsWith(prefix))) {
    return message;
  }
  return GENERIC_ERROR_MESSAGE;
}
