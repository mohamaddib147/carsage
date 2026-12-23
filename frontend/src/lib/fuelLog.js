// Helpers for the Fuel Log (CAR-53): validating the "add a fill-up" form, today's
// date, price per liter, sorting, and showing dates and liters (money is shown through
// lib/currency.js and components/Price.jsx, CAR-54). Pure
// functions so they are easy to test; the page (pages/FuelLogPage.jsx) wires
// them to Supabase.
//
// The limits mirror the database CHECK constraints on `fuel_logs`
// (docs/db_migrations/2026-09-21_car53_fuel_logs.sql), which are the real
// server-side check because the browser writes to the table directly. They
// live in limits.js next to the other mirrored limits — change them together.

import { LIMITS } from "./limits.js";
import { convertAmount } from "./currency.js";
import { t } from "../i18n/index.js";

/**
 * Today's date as YYYY-MM-DD in the user's own time zone. (toISOString would
 * give the UTC date, which is "tomorrow" or "yesterday" for part of the day.)
 * @param {Date} [now]
 * @returns {string}
 */
export function todayLocal(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

/** True for a real calendar date written YYYY-MM-DD (rejects 2026-02-30). */
function isRealDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

/**
 * Validates the add-a-fill-up form. All three fields are required and the two
 * numbers must be positive.
 * @param {{ date: string, liters: string, cost: string }} values - raw form text.
 * @param {string} [today] - today's date (YYYY-MM-DD); a parameter so tests can pin it.
 * @returns {{ date?: string, liters?: string, cost?: string }} a message per invalid field; {} when valid.
 */
export function getFillUpErrors({ date, liters, cost }, today = todayLocal()) {
  const errors = {};

  if (!date) {
    errors.date = t("Choose the date of the fill-up.");
  } else if (!isRealDate(date)) {
    errors.date = t("That isn't a valid date.");
  } else if (date > today) {
    errors.date = t("The date can't be in the future.");
  } else if (date < LIMITS.MIN_FILL_DATE) {
    errors.date = t("That date is too far in the past.");
  }

  const litersText = String(liters ?? "").trim();
  const litersNumber = Number(litersText);
  if (litersText === "") {
    errors.liters = t("Liters are required.");
  } else if (!Number.isFinite(litersNumber) || litersNumber <= 0) {
    errors.liters = t("Liters must be a number greater than 0.");
  } else if (litersNumber > LIMITS.MAX_FILL_LITERS) {
    errors.liters = t`Liters must be ${LIMITS.MAX_FILL_LITERS} or less.`;
  }

  const costText = String(cost ?? "").trim();
  const costNumber = Number(costText);
  if (costText === "") {
    errors.cost = t("Cost is required.");
  } else if (!Number.isFinite(costNumber) || costNumber <= 0) {
    errors.cost = t("Cost must be a number greater than 0.");
  } else if (costNumber > LIMITS.MAX_FILL_COST) {
    errors.cost = t("That cost is too large.");
  }

  return errors;
}

/**
 * What a liter cost on this fill-up, in the currency the cost was entered in.
 * @param {{ liters: number | string, cost_amount: number | string }} entry
 * @returns {number | null} null when the liters are missing or not positive.
 */
export function pricePerLiter(entry) {
  const liters = Number(entry.liters);
  const cost = Number(entry.cost_amount);
  if (!Number.isFinite(liters) || liters <= 0 || !Number.isFinite(cost)) return null;
  return cost / liters;
}

/**
 * An already-logged fill-up that looks like this one typed twice: same date, liters, cost and currency.
 * @param {{ date: string, liters: string, cost: string, currency: "USD" | "LBP" }} values - the form's values.
 * @param {object[] | null} entries - the SAME car's other fill-ups (leave out the one being edited).
 * @returns {object | undefined} the matching fill-up, if any.
 */
export function findDuplicateFillUp({ date, liters, cost, currency }, entries) {
  return entries?.find((entry) =>
    entry.filled_at === date &&
    Number(entry.liters) === Number(liters) &&
    Number(entry.cost_amount) === Number(cost) &&
    entry.cost_currency === currency);
}

const DAY_MS = 86_400_000;

/**
 * The published price in effect on a date: the latest quote on or before it, but never one carried past the next
 * scheduled update (prices change on Tuesdays and Fridays) or more than 3 days old, so a missed update never feeds a
 * calculation or comparison with an outdated price.
 * @param {{ date: string, lbp_per_liter: number }[]} history - one grade's saved quotes, oldest first.
 * @param {string} date - YYYY-MM-DD
 * @returns {{ date: string, lbp_per_liter: number } | null}
 */
export function publishedPriceOn(history, date) {
  const point = history.findLast((row) => row.date <= date);
  if (!point) return null;
  const days = (Date.parse(date) - Date.parse(point.date)) / DAY_MS;
  if (days > 3) return null;
  for (let i = 1; i <= days; i++) {
    const weekday = new Date(Date.parse(point.date) + i * DAY_MS).getUTCDay();
    if (weekday === 2 || weekday === 5) return null;
  }
  return point;
}

/**
 * Smart fill-up: when only one of liters or cost is typed, works out the other at a price per liter.
 * @param {{ liters: string, cost: string, currency: "USD" | "LBP" }} values - the form's raw text.
 * @param {number | null | undefined} lbpPerLiter - the published price for the fill-up's date and grade.
 * @returns {{ field: "liters" | "cost", value: string } | null} the empty field and its value as form text
 *   (cost: cents for USD, whole pounds for LBP; liters: 2 decimals); null when both or neither are typed or there is no price.
 */
export function suggestFillUp({ liters, cost, currency }, lbpPerLiter) {
  if (!(lbpPerLiter > 0)) return null;
  const typed = (text) => String(text ?? "").trim() !== "" && Number(text) > 0;
  if (typed(liters) && String(cost ?? "").trim() === "") {
    const amount = convertAmount(Number(liters) * lbpPerLiter, "LBP", currency);
    return { field: "cost", value: currency === "LBP" ? String(Math.round(amount)) : amount.toFixed(2) };
  }
  if (typed(cost) && String(liters ?? "").trim() === "") {
    const amount = convertAmount(Number(cost), currency, "LBP") / lbpPerLiter;
    return { field: "liters", value: String(Math.round(amount * 100) / 100) };
  }
  return null;
}

/** Monthly estimate floors: enough fill-ups over enough days that one big fill-up can't set the figure. */
export const MIN_FILL_UPS_FOR_ESTIMATE = 3;
export const MIN_DAYS_FOR_ESTIMATE = 28;
const ESTIMATE_WINDOW_DAYS = 90;

/**
 * Estimated monthly fuel cost from recent driving, from the last 90 days of fill-ups: the fuel bought AFTER the oldest
 * of them, over the days from the oldest to the newest, scaled to 30 days. (The oldest fill-up's fuel was used before
 * the span starts and the newest one's after it ends, so counting one end only keeps each fill-up matched to its
 * driving days, and saving a fill-up doesn't make the figure jump.)
 * @param {object[]} entries - ONE car's fill-ups.
 * @param {string} today - YYYY-MM-DD; fill-ups after it are left out.
 * @param {"USD" | "LBP"} currency - the currency of the result.
 * @returns {{ amount: number, fillUps: number, days: number } | null} null below the floors (3 fill-ups spanning 28 days).
 */
export function monthlyFuelEstimate(entries, today, currency) {
  const from = new Date(Date.parse(today) - ESTIMATE_WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10);
  const recent = sortFillUps(entries.filter((entry) => entry.filled_at > from && entry.filled_at <= today)).reverse();
  if (recent.length < MIN_FILL_UPS_FOR_ESTIMATE) return null;
  const days = (Date.parse(recent.at(-1).filled_at) - Date.parse(recent[0].filled_at)) / DAY_MS;
  if (days < MIN_DAYS_FOR_ESTIMATE) return null;
  const spent = recent.slice(1).reduce(
    (sum, entry) => sum + convertAmount(Number(entry.cost_amount), entry.cost_currency, currency), 0);
  return { amount: (spent / days) * 30, fillUps: recent.length, days };
}

/** Fuel prices in Lebanon are posted per 20-liter canister, so that is the unit shown next to the per-liter figure. */
export const CANISTER_LITERS = 20;

/**
 * What 20 liters cost at this fill-up's price per liter, in the currency the cost was entered in.
 * Derived from the same figure as `pricePerLiter` (price per liter x 20), not from a rounded copy of
 * it, so it never picks up a rounding error.
 * @param {{ liters: number | string, cost_amount: number | string }} entry
 * @returns {number | null} null when the price per liter can't be worked out.
 */
export function pricePer20Liters(entry) {
  const perLiter = pricePerLiter(entry);
  return perLiter == null ? null : perLiter * CANISTER_LITERS;
}

/**
 * Newest fill-up first: by the date filled, then by when it was logged (so two
 * fill-ups on the same day keep the later entry on top). Returns a new array.
 * @param {{ filled_at: string, created_at?: string }[]} entries
 */
export function sortFillUps(entries) {
  return [...entries].sort(
    (a, b) =>
      b.filled_at.localeCompare(a.filled_at) ||
      String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")),
  );
}

/**
 * One point per fill-up for the "Fill-Up History" bar chart: liters filled
 * (the bar's height) plus date and cost for the tooltip, oldest first (left
 * to right, reading order for a history). Cost is converted to a single
 * currency so entries logged in USD and LBP compare on the same tooltip
 * scale; liters need no conversion.
 * @param {{ filled_at: string, created_at?: string, liters: number | string, cost_amount: number | string, cost_currency: "USD" | "LBP" }[]} entries
 * @param {"USD" | "LBP"} currency - the currency to show each point's cost in.
 * @returns {{ date: string, liters: number, cost: number }[]} `date` is the fill-up's date (YYYY-MM-DD); an entry with an unusable liters figure is skipped.
 */
export function fillUpChartPoints(entries, currency) {
  return sortFillUps(entries)
    .reverse() // sortFillUps is newest-first; a history chart reads oldest-first.
    .map((entry) => {
      const liters = Number(entry.liters);
      if (!Number.isFinite(liters)) return null;
      return {
        date: entry.filled_at,
        liters,
        cost: convertAmount(Number(entry.cost_amount), entry.cost_currency, currency),
      };
    })
    .filter(Boolean);
}

/** Liters with up to two decimals and no trailing zeros: 19.6 -> "19.6", 30 -> "30". */
export function formatLiters(liters) {
  return Number(liters).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

// Fixed month names: Intl's short month differs between browsers and versions
// ("Sep" vs "Sept"), and a log reads better when every date looks the same.
const MONTHS = [t("Jan"), t("Feb"), t("Mar"), t("Apr"), t("May"), t("Jun"), t("Jul"), t("Aug"), t("Sep"), t("Oct"), t("Nov"), t("Dec")];

/**
 * "2026-09-21" -> "21 Sep 2026". Built from the text's own parts, so there is
 * no time-zone shift (parsing it as a Date would treat it as UTC midnight).
 * @param {string} isoDate - YYYY-MM-DD
 * @returns {string} the original text if it isn't a real date.
 */
export function formatFillDate(isoDate) {
  if (!isRealDate(isoDate)) return isoDate;
  const [year, month, day] = isoDate.split("-").map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

/** Maps a car's general fuel_type onto the price bucket fuel-prices
 * tracks — mirrors app/routers/trip_planner.py's
 * _price_bucket_for_car_fuel_type so the prefilled price matches what
 * the backend would pick by default. A gasoline (or hybrid/other) car uses
 * the owner's preferred grade (cars.preferred_fuel_grade), else 95; diesel and
 * electric ignore it. */
export function priceBucketForFuelType(fuelType, preferredGrade = null) {
  const normalized = (fuelType || "").trim().toLowerCase();
  if (normalized === "diesel") return "diesel";
  if (normalized === "electric") return null;
  return preferredGrade === "98_octane" ? "98_octane" : "95_octane";
}

/** The gasoline grades an owner can choose between (cars.preferred_fuel_grade), with their labels. */
export const GASOLINE_GRADES = { "95_octane": t("Gasoline 95"), "98_octane": t("Gasoline 98") };
