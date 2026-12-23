// One car at a glance for the Dashboard (CAR-78): its odometer, fuel economy, last fill-up and next
// service, plus (fuelCostTiles) its fuel cost per km and full-tank cost at this week's price. Pure; built only from the existing helpers, so each figure is the one the other screens show:
//   * odometer     - latestOdometer(), as the Maintenance page uses;
//   * economy      - realEfficiency() under the Trip Planner's rule (meetsTripPlannerFloor, mirroring the
//                    backend gate): the real average once it rests on enough fill-ups and km, else the car's
//                    rated km/L, else "not enough data yet". The same choice Trip Planner makes for its estimate,
//                    including falling back to the rated figure when the fill-ups could not be read;
//   * lastFillUp   - the newest fill-up by sortFillUps(), as the Fuel Log lists them;
//   * nextService  - the most urgent maintenance item by maintenanceStatus() and sortByUrgency().
// Every figure comes from THIS car's rows only (filtered by car_id here, whatever the caller passes), and is
// never NaN, zero or made up: a missing figure is null, and the economy says which source it is.

import { convertAmount } from "./currency.js";
import { GASOLINE_GRADES, priceBucketForFuelType, sortFillUps } from "./fuelLog.js";
import { maintenanceStatus, sortByUrgency } from "./maintenance.js";
import {
  latestOdometer, MAX_PLAUSIBLE_KM_PER_L, meetsTripPlannerFloor, MIN_DISTANCE_FOR_TRIP_PLANNER, readingOf, realEfficiency, STEP_STATUS, stepDispositions,
} from "./odometer.js";
import { t } from "../i18n/index.js";

export const ECONOMY_SOURCE = {
  REAL: "real",
  RATED: "rated",
  NONE: "none", // not enough fill-ups and no rated figure
  UNAVAILABLE: "unavailable", // the fill-ups could not be read and there is no rated figure
};

/** The words that go with each economy source. */
export const ECONOMY_LABELS = {
  [ECONOMY_SOURCE.REAL]: t("Real average"),
  [ECONOMY_SOURCE.RATED]: t("Rated"),
  [ECONOMY_SOURCE.NONE]: t("Not enough data yet"),
  [ECONOMY_SOURCE.UNAVAILABLE]: t("Couldn't load your fill-ups"),
};

/** A positive finite number, or null. */
function positive(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/**
 * The car's economy under the Trip Planner rule.
 * @param {object[] | null} fillUps - this car's fill-ups, or null when they could not be read.
 * @param {number | string | null | undefined} rated - the car's fuel_efficiency.
 * @returns {{ source: string, kmPerLiter: number | null, intervalCount: number, distanceKm: number }}
 */
export function economyOf(fillUps, rated) {
  const real = fillUps ? realEfficiency(fillUps) : null;
  const measured = { intervalCount: real?.intervalCount ?? 0, distanceKm: real?.distanceKm ?? 0 };
  if (meetsTripPlannerFloor(real) && positive(real.kmPerLiter) != null) {
    return { source: ECONOMY_SOURCE.REAL, kmPerLiter: real.kmPerLiter, ...measured };
  }
  const ratedKmPerLiter = positive(rated);
  if (ratedKmPerLiter != null) return { source: ECONOMY_SOURCE.RATED, kmPerLiter: ratedKmPerLiter, ...measured };
  return { source: fillUps ? ECONOMY_SOURCE.NONE : ECONOMY_SOURCE.UNAVAILABLE, kmPerLiter: null, ...measured };
}

/**
 * @param {object} car - a `cars` row.
 * @param {{ fuelLogs: object[] | null, maintenanceItems: object[] | null, today: string }} data -
 *   the user's fill-ups and maintenance items (any car; null when that request failed) and today's Beirut date.
 * @returns {{
 *   odometer: { km: number, filledAt: string } | null,
 *   economy: { source: string, kmPerLiter: number | null, intervalCount: number, distanceKm: number },
 *   lastFillUp: { filledAt: string, liters: number | null, costAmount: number | null, costCurrency: string | null } | null,
 *   nextService: { item: object, status: object } | null,
 *   fuelLogsFailed: boolean,
 *   maintenanceFailed: boolean,
 * }}
 */
export function carSnapshot(car, { fuelLogs, maintenanceItems, today }) {
  const fillUps = fuelLogs ? fuelLogs.filter((row) => row.car_id === car.id) : null;
  const odometer = fillUps ? latestOdometer(fillUps) : null;

  const newest = fillUps && fillUps.length > 0 ? sortFillUps(fillUps)[0] : null;
  const lastFillUp = newest
    ? {
        filledAt: newest.filled_at,
        liters: positive(newest.liters),
        costAmount: positive(newest.cost_amount),
        costCurrency: newest.cost_currency ?? null,
      }
    : null;

  let nextService = null;
  if (maintenanceItems) {
    const rows = maintenanceItems
      .filter((item) => item.car_id === car.id)
      .map((item) => ({ item, status: maintenanceStatus(item, item.maintenance_records ?? [], odometer?.km ?? null, today) }));
    nextService = sortByUrgency(rows)[0] ?? null;
  }

  return {
    odometer,
    economy: economyOf(fillUps, car.fuel_efficiency),
    lastFillUp,
    nextService,
    fuelLogsFailed: fuelLogs === null,
    maintenanceFailed: maintenanceItems === null,
  };
}

const GRADE_LABELS = { ...GASOLINE_GRADES, diesel: t("Diesel") };

/**
 * The Dashboard's "Cost per km" and "Full tank today" for one car, at this week's published price for the car's grade
 * (its preferred gasoline grade, or diesel; the same grade Fuel Log and Trip Planner use).
 * @param {object} car - a `cars` row.
 * @param {{ kmPerLiter: number | null, source: string }} economy - economyOf()'s result (real average or rated).
 * @param {object | null | undefined} prices - the GET /trip-planner/fuel-prices reply; undefined while loading, null
 *   when it failed.
 * @returns {{ loading: true } | { grade: string | null, gradeLabel: string | null, lbpPerLiter: number | null,
 *   stale: boolean, fullTank: { lbp: number, liters: number } | null, perKm: { lbp: number, source: string } | null }}
 *   fullTank needs a price and the tank size; perKm needs a price that is not outdated and a km/L.
 */
export function fuelCostTiles(car, economy, prices) {
  if (prices === undefined) return { loading: true };
  const grade = priceBucketForFuelType(car.fuel_type, car.preferred_fuel_grade);
  const lbpPerLiter = grade ? positive(prices?.prices?.[grade]?.lbp_per_liter) : null;
  const stale = Boolean(grade && prices?.details?.[grade]?.stale);
  const tank = positive(car.fuel_tank_capacity_liters);
  return {
    grade,
    gradeLabel: grade ? GRADE_LABELS[grade] : null,
    lbpPerLiter,
    stale,
    fullTank: lbpPerLiter && tank ? { lbp: tank * lbpPerLiter, liters: tank } : null,
    // An outdated price would give a misleading running cost, so none is worked out from it.
    perKm: lbpPerLiter && !stale && economy?.kmPerLiter
      ? { lbp: lbpPerLiter / economy.kmPerLiter, source: economy.source }
      : null,
  };
}

/** The full cost per km needs readings at least this far apart, so one yearly bill is not spread over a few trips. */
export const MIN_DAYS_FOR_FULL_COST = 90;

/**
 * What the car really cost per km: every logged fill-up and expense between its first and last odometer readings of
 * the past year, over the km between them. Null rather than a misleading figure when the readings are too close
 * (under 90 days or 500 km), when there are too few full tanks to know the car's usual km/L, or when the km don't fit
 * the liters logged (a typo in a reading, or fill-ups not logged).
 * @param {object[]} fuelLogs - ONE car's fuel_logs rows.
 * @param {object[]} expenses - the SAME car's car_expenses rows.
 * @param {string} today - today's Beirut date (YYYY-MM-DD).
 * @returns {{ lbp: number, distanceKm: number, from: string, to: string } | null} the cost per km in LBP, and the km
 *   and dates (YYYY-MM-DD) it rests on.
 */
export function fullCostPerKm(fuelLogs, expenses, today) {
  if (!meetsTripPlannerFloor(realEfficiency(fuelLogs))) return null; // too few full tanks to tell a typo from real driving
  const yearAgo = `${Number(today.slice(0, 4)) - 1}${today.slice(4)}`;
  const dispositions = stepDispositions(fuelLogs);
  const rows = sortFillUps(fuelLogs).reverse().filter((row) => row.filled_at >= yearAgo && row.filled_at <= today);
  const read = rows.filter((row) => readingOf(row) != null && dispositions.get(row.id)?.status !== STEP_STATUS.DISCARDED);
  const first = read[0];
  const last = read[read.length - 1];
  if (!first || Date.parse(last.filled_at) - Date.parse(first.filled_at) < MIN_DAYS_FOR_FULL_COST * 86_400_000) return null;
  const distanceKm = readingOf(last) - readingOf(first);
  if (distanceKm < MIN_DISTANCE_FOR_TRIP_PLANNER) return null;

  // The first fill-up refilled the tank for km driven before its reading, so its fuel is left out.
  const fills = rows.slice(rows.indexOf(first) + 1, rows.indexOf(last) + 1);
  const litersOf = (list) => list.reduce((sum, row) => sum + Number(row.liters), 0);
  // One mistyped reading at either end changes the whole distance, so the window has to agree with the car's usual
  // km/L: the median of its full-tank steps, which one bad step can't move.
  const steps = [...dispositions.values()].filter((step) => step.status === STEP_STATUS.IN_RANGE).map((step) => step.kmPerLiter).sort((a, b) => a - b);
  const usual = (steps[(steps.length - 1) >> 1] + steps[steps.length >> 1]) / 2;
  const ratio = distanceKm / litersOf(fills) / usual;
  if (!(ratio < 1.4 && ratio > 1 / 1.4)) return null;
  // No step may go backwards or beat the best plausible km/L. No lower limit: topping up after a short drive is normal.
  const badStep = read.slice(1).some((row, index) => {
    const km = readingOf(row) - readingOf(read[index]);
    const liters = litersOf(rows.slice(rows.indexOf(read[index]) + 1, rows.indexOf(row) + 1));
    return !(km >= 0 && km <= MAX_PLAUSIBLE_KM_PER_L * liters);
  });
  if (badStep) return null;
  const spent = expenses.filter((row) => row.spent_on >= first.filled_at && row.spent_on <= last.filled_at);
  const lbp =
    fills.reduce((sum, row) => sum + convertAmount(Number(row.cost_amount), row.cost_currency, "LBP"), 0) +
    spent.reduce((sum, row) => sum + convertAmount(Number(row.amount), row.currency, "LBP"), 0);
  return Number.isFinite(lbp) && lbp > 0 ? { lbp: lbp / distanceKm, distanceKm, from: first.filled_at, to: last.filled_at } : null;
}
