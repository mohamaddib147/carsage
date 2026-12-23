// Only confirmed full tanks bound measured spans. See backend/app/services/real_efficiency.py.
import { LIMITS } from "./limits.js";
import { formatFillDate, sortFillUps } from "./fuelLog.js";
import { t } from "../i18n/index.js";

export const MIN_PLAUSIBLE_KM_PER_L = 2;
export const MAX_PLAUSIBLE_KM_PER_L = 40;

// Trip Planner uses the real average only once it rests on at least this many complete intervals
// AND this many km of measured driving (both floors; see the backend
// gate in trip_planner.py, which is the authority). These two constants drive the
// Fuel Log's "starts using it after..." message.
export const MIN_INTERVALS_FOR_TRIP_PLANNER = 3;
export const MIN_DISTANCE_FOR_TRIP_PLANNER = 500;

/**
 * A fill-up's odometer reading as a number, or null when it has none (legacy rows)
 * or the stored value is unusable.
 * @param {{ odometer_km?: number | string | null }} entry
 * @returns {number | null}
 */
export function readingOf(entry) {
  const value = entry?.odometer_km;
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** Oldest fill-up first (date, then when it was logged). Returns a new array. */
function chronological(entries) {
  return sortFillUps(entries).reverse();
}

/** "84250" -> "84,250 km". */
export function formatKm(km) {
  return t`${Math.round(Number(km)).toLocaleString("en-US")} km`;
}

/** 9 -> "9.0", 16.666 -> "16.7". */
export function formatKmPerLiter(kmPerLiter) {
  return Number(kmPerLiter).toFixed(1);
}

/** True for an interval's km/L inside the plausible range (inclusive). */
function isPlausible(kmPerLiter) {
  return kmPerLiter >= MIN_PLAUSIBLE_KM_PER_L && kmPerLiter <= MAX_PLAUSIBLE_KM_PER_L;
}

/**
 * The closest readings on either side of a date: `previous` is the latest reading
 * on or before it (a same-day fill-up already logged counts as earlier), `next` the
 * earliest reading after it.
 *
 * A reading whose step the average DISCARDED (a saved typo like 846,100 instead of
 * 84,610) is NOT used as a neighbour. Treating
 * a saved typo as the floor would make every correct reading after it look "too low"
 * forever. A reading that was merely part of a partial fill (merged, not discarded) is
 * a real reading and is kept.
 * @param {string} date - YYYY-MM-DD
 * @param {object[]} entries - one car's fill-ups.
 * @returns {{ previous: { km: number, date: string } | null, next: { km: number, date: string } | null }}
 */
function neighbourReadings(date, entries, createdAt) {
  let previous = null;
  let next = null;
  const dispositions = stepDispositions(entries);
  for (const entry of chronological(entries)) {
    const km = readingOf(entry);
    if (km == null) continue;
    if (dispositions.get(entry.id)?.status === STEP_STATUS.DISCARDED) continue;
    const before = entry.filled_at < date ||
      (entry.filled_at === date && (!createdAt || entry.created_at < createdAt));
    if (before) previous = { km, date: entry.filled_at };
    else if (!next) next = { km, date: entry.filled_at };
  }
  return { previous, next };
}

/**
 * Hard checks on the optional Odometer field: the shape and range the database
 * itself enforces (whole km, 1 to 2,000,000). A reading failing these can't be saved.
 * @param {string} text - the raw field text (digits only from FormattedNumberInput).
 * @returns {string | undefined} a message, or undefined when blank or valid.
 */
export function getOdometerError(text) {
  const raw = String(text ?? "").replace(/,/g, "").trim();
  if (raw === "") return undefined;
  if (!/^\d+$/.test(raw)) return t("Enter the odometer as a whole number of km.");
  const km = Number(raw);
  if (km < 1) return t("The odometer reading must be greater than 0.");
  if (km > LIMITS.MAX_ODOMETER_KM) {
    return t`That reading is too large (the limit is ${formatKm(LIMITS.MAX_ODOMETER_KM)}). Check for an extra digit.`;
  }
  return undefined;
}

/**
 * Soft check: a reading that isn't higher than the car's previous reading, or
 * isn't lower than a later one. Odometers only go up, so this is usually a typo,
 * but it is a WARNING the user can override ("Save anyway"), not a block: if an
 * earlier saved reading is itself the typo (e.g. the very first one), blocking
 * would make every correct reading after it impossible to save. This rule lives in the form only; the database does not
 * enforce reading order.
 * Shared by the Fuel Log and Maintenance's "Mark as done". The Fuel Log treats a reading EQUAL to the previous
 * one as a typo too; Mark as done passes `allowEqual` because its form is pre-filled with the car's latest
 * reading, and finishing a service at the reading the car already has is the normal case.
 * @param {string} text - the raw field text.
 * @param {string} date - the fill-up's (or completion's) date (YYYY-MM-DD).
 * @param {object[]} entries - the SAME car's existing fill-ups.
 * @param {{ allowEqual?: boolean, createdAt?: string }} [options] - `allowEqual`: a reading equal to a neighbouring one is fine.
 * @returns {string | undefined} a warning, or undefined when blank, invalid
 *   (see getOdometerError) or in order.
 */
export function getOdometerOrderWarning(text, date, entries, { allowEqual = false, createdAt } = {}) {
  if (getOdometerError(text)) return undefined;
  const raw = String(text ?? "").replace(/,/g, "").trim();
  if (raw === "") return undefined;
  const km = Number(raw);

  const { previous, next } = neighbourReadings(date, entries, createdAt);
  if (previous && (allowEqual ? km < previous.km : km <= previous.km)) {
    return t`This isn't higher than your previous reading of ${formatKm(previous.km)} (${formatFillDate(previous.date)}). Odometers only go up, so check it for a typo.`;
  }
  if (next && (allowEqual ? km > next.km : km >= next.km)) {
    return t`This isn't lower than your later reading of ${formatKm(next.km)} (${formatFillDate(next.date)}). Check the reading and the date.`;
  }
  return undefined;
}

/**
 * Distance since the previous reading for a reading being typed, so a typo (an
 * extra digit) is obvious before saving.
 * @param {string} text - the raw field text.
 * @param {string} date - the fill-up's date.
 * @param {object[]} entries - the same car's fill-ups.
 * @param {string} [litersText] - liters typed so far; used to flag an implausible km/L.
 * @returns {{ distanceKm: number, previousKm: number, implausible: boolean } | null}
 *   null when the reading is blank/invalid, out of order, or there's no earlier reading.
 */
export function distanceSincePrevious(text, date, entries, litersText = "", createdAt) {
  if (getOdometerError(text)) return null;
  const raw = String(text ?? "").replace(/,/g, "").trim();
  if (raw === "") return null;
  const { previous } = neighbourReadings(date, entries, createdAt);
  if (!previous) return null;
  const distanceKm = Number(raw) - previous.km;
  if (distanceKm <= 0) return null; // out of order: getOdometerOrderWarning explains it instead
  const liters = Number(litersText);
  const implausible = Number.isFinite(liters) && liters > 0 && !isPlausible(distanceKm / liters);
  return { distanceKm, previousKm: previous.km, implausible };
}

/**
 * Rough per-fill-up km/L for each fill-up that closes a measured step (distance since
 * the previous reading / this fill-up's liters). This is only a guide for the table:
 * a partial fill makes an individual figure swing; the run average (realEfficiency)
 * is the reliable number.
 * @param {object[]} entries - one car's fill-ups, any order.
 * @returns {Map<string, { distanceKm: number, kmPerLiter: number, plausible: boolean }>}
 *   keyed by entry id; a fill-up with no step (first one, no reading, or the
 *   previous fill-up has none) is simply absent.
 */
export function fillUpEfficiencies(entries) {
  const result = new Map();
  const ordered = chronological(entries);
  for (let index = 1; index < ordered.length; index += 1) {
    const start = readingOf(ordered[index - 1]);
    const end = readingOf(ordered[index]);
    const liters = Number(ordered[index].liters);
    if (start == null || end == null || !Number.isFinite(liters) || liters <= 0) continue;
    const distanceKm = end - start;
    const kmPerLiter = distanceKm / liters;
    result.set(ordered[index].id, {
      distanceKm,
      kmPerLiter,
      plausible: distanceKm > 0 && isPlausible(kmPerLiter),
    });
  }
  return result;
}

export const STEP_STATUS = { IN_RANGE: "in_range", MERGED: "merged", DISCARDED: "discarded" };

function measuredSpans(entries) {
  const spans = [];
  let start = null;
  let volume = 0;
  let partials = [];
  for (const entry of chronological(entries)) {
    const liters = Number(entry.liters);
    if (!Number.isFinite(liters) || liters <= 0) start = null;
    if (start !== null) volume += liters;
    if (entry.full_tank !== true) {
      if (start !== null) partials.push(entry.id);
      continue;
    }
    const end = readingOf(entry);
    if (start !== null && end !== null && volume > 0) {
      const distanceKm = end - start;
      spans.push({ date: entry.filled_at, id: entry.id, distanceKm, liters: volume, partials, kmPerLiter: distanceKm / volume });
    }
    start = end;
    volume = 0;
    partials = [];
  }
  return spans;
}

// Compare the latest measured consumption with the three previous intervals.
// A month boundary must never split the liters used between two full tanks.
export function consumptionTrend(entries, month) {
  const spans = measuredSpans(entries).filter(span =>
    span.date.slice(0, 7) <= month && isPlausible(span.kmPerLiter));
  const latest = spans.at(-1);
  if (!latest || latest.date.slice(0, 7) !== month) return null;
  const prior = spans.slice(-4, -1);
  const current = 100 / latest.kmPerLiter;
  const baseline = prior.length === 3
    ? 100 * prior.reduce((sum, span) => sum + span.liters, 0) /
      prior.reduce((sum, span) => sum + span.distanceKm, 0)
    : null;
  return { current, baseline, date: latest.date };
}

export function stepDispositions(entries) {
  const result = new Map();
  for (const { id, kmPerLiter, partials } of measuredSpans(entries)) {
    const valid = isPlausible(kmPerLiter);
    result.set(id, { kmPerLiter, status: valid ? STEP_STATUS.IN_RANGE : STEP_STATUS.DISCARDED });
    if (valid) for (const key of partials) result.set(key, { status: STEP_STATUS.MERGED });
  }
  return result;
}

export function realEfficiency(entries) {
  let distanceKm = 0;
  let liters = 0;
  let intervalCount = 0;
  for (const span of measuredSpans(entries)) {
    if (!isPlausible(span.kmPerLiter)) continue;
    distanceKm += span.distanceKm;
    liters += span.liters;
    intervalCount++;
  }
  if (intervalCount === 0) return null;
  return { kmPerLiter: distanceKm / liters, intervalCount, distanceKm };
}

/**
 * Whether Trip Planner uses this real average (both floors met), the frontend copy of the
 * backend gate in trip_planner.py (MIN_INTERVALS_FOR_ESTIMATE, MIN_DISTANCE_KM_FOR_ESTIMATE).
 * Shared by the Fuel Log's note and the Dashboard's car snapshot (CAR-78).
 * @param {{ intervalCount: number, distanceKm: number } | null} real - realEfficiency()'s result.
 * @returns {boolean}
 */
export function meetsTripPlannerFloor(real) {
  return Boolean(real) && real.intervalCount >= MIN_INTERVALS_FOR_TRIP_PLANNER && real.distanceKm >= MIN_DISTANCE_FOR_TRIP_PLANNER;
}

/**
 * The car's latest odometer reading (by fill-up date), for distance-based
 * features such as maintenance reminders (CAR-62).
 * @param {object[]} entries - ONE car's fill-ups.
 * @returns {{ km: number, filledAt: string } | null} null with no reading at all.
 */
export function latestOdometer(entries) {
  const withReading = chronological(entries).filter((entry) => readingOf(entry) != null);
  const last = withReading[withReading.length - 1];
  return last ? { km: readingOf(last), filledAt: last.filled_at } : null;
}
