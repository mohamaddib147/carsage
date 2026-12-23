// Fuel Log screen (CAR-53): a per-car log of fuel fill-ups. The user adds an
// entry (date, liters, cost) and sees that car's fill-ups newest first, each with
// its computed price per liter and per 20 liters (the canister size Lebanese fuel
// prices are quoted in). Entries are read and written straight to the `fuel_logs`
// table through Supabase: row-level security scopes every row to its owner, and the
// table's CHECK constraints are the server-side input validation (this page
// validates first only for fast, friendly feedback).
//
// With more than one car a selector switches the log. Loaded fill-ups are stored
// together with the id of the car they belong to and are only shown while that id
// is the selected car, so one car's fill-ups can never appear under another — not
// after a switch, not when a slow reply arrives late, not when a save finishes late.
//
// The cost is kept exactly as typed with its currency (USD or LBP). The form's
// currency starts on the user's primary currency (CAR-54) and follows the header
// toggle until they pick one here themselves; every figure in the list is shown
// through <Price>, so the toggle changes them all.
//
// CAR-61: an optional Odometer (km) field. Its shape and range (whole km, 1 to
// 2,000,000) are hard checks, mirroring the database. Reading ORDER is checked in
// this form only (the database doesn't enforce it): a reading that isn't higher
// than the car's previous one, or isn't lower than a later one, shows a warning
// with a "Save anyway" button rather than being blocked, because an earlier saved
// typo would otherwise block every correct reading after it. The form also shows the distance since the last reading so a typo
// stands out. The monthly table shows km/L at confirmed full tanks.
// The average spans all months for the selected car.
//
// Dashboard fix: the reading stays optional for partial fills, but saving without one first asks
// "Skip the odometer? Fuel economy and service reminders need it." with a "Save without odometer" button, the last
// step of the same confirm chain (scrolled into view when it appears, since the submit button is further down), and
// the field's hint says why the reading matters.
//
// PLAN-05: each row has a Delete button with the same inline confirm as the Expenses table ("Delete this fill-up?",
// Delete / Keep it). A deleted row leaves the
// list held on screen, so the chart, the per-liter figures and the real km/L recompute without a reload.
//
// Fuel accuracy: the form lives in a modal <dialog> panel (slide-out on desktop, full screen on a phone), opened by
// "Log a fill-up", Edit or "Add your first fill-up" and closed after a save, by Close or by Escape. It stays mounted,
// so an unfinished entry survives closing. Before saving it also asks about a likely duplicate, and with only liters
// or cost typed it offers the other at the published price for the date and the car's grade.

import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useScrollToAlert } from "../lib/scrollToAlert.js";
import { Link } from "react-router-dom";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import FormattedNumberInput from "../components/FormattedNumberInput.jsx";
import WeeklyPrices from "../components/WeeklyPrices.jsx";
import PageShell from "../components/PageShell.jsx";
import Price from "../components/Price.jsx";
import { useAuth } from "../auth/useAuth.js";
import { useCurrency } from "../currency/useCurrency.js";
import { apiFetch } from "../lib/apiClient.js";
import { CURRENCIES, formatMoney } from "../lib/currency.js";
import { supabase } from "../lib/supabaseClient.js";
import { describeActionError, describeApiFetchError, describeSaveError, LIMITS } from "../lib/limits.js";
import { getPricePerLiterWarning, getTankCapacityWarning } from "../lib/fuelCamera.js";
import { getPhotoFileError } from "../lib/photoReencode.js";
import { scanPhoto } from "../lib/scanPhoto.js";
import { GEMINI_PRIVACY_NOTICE } from "../lib/geminiPrivacyNotice.js";
import {
  fillUpChartPoints,
  findDuplicateFillUp,
  formatFillDate,
  formatLiters,
  GASOLINE_GRADES,
  getFillUpErrors,
  monthlyFuelEstimate,
  priceBucketForFuelType,
  pricePer20Liters,
  pricePerLiter,
  publishedPriceOn,
  sortFillUps,
  suggestFillUp,
  todayLocal,
} from "../lib/fuelLog.js";
import {
  consumptionTrend,
  distanceSincePrevious,
  formatKm,
  formatKmPerLiter,
  getOdometerError,
  getOdometerOrderWarning,
  meetsTripPlannerFloor,
  MIN_DISTANCE_FOR_TRIP_PLANNER,
  MIN_INTERVALS_FOR_TRIP_PLANNER,
  readingOf,
  realEfficiency,
  STEP_STATUS,
  stepDispositions,
} from "../lib/odometer.js";
import { useActiveCar } from "../theme/useActiveCar.js";
import { Camera } from "../components/iconsMore.jsx";
import "./fuelLogHistory.css";
import { dateLocale, keepOrder, rich, t } from "../i18n/index.js";

const ENTRY_COLUMNS = "id, filled_at, liters, cost_amount, cost_currency, created_at, full_tank, odometer_km";
const DELETE_FAILED = t("Could not delete this fill-up. Please try again.");

/**
 * Callback ref for the history's scroll box: while its table is wider than it, the node carries `data-scrolls`, and
 * fuelLogHistory.css then shows the "scroll sideways" hint. It re-checks whenever the box or the table changes size
 * (window width, currency, month). Does nothing where ResizeObserver is missing.
 * @param {HTMLElement | null} node the scroll box (a table is its first child)
 * @returns {(() => void) | undefined} cleanup that stops watching
 */
function watchOverflow(node) {
  if (!node || typeof ResizeObserver === "undefined") return undefined;
  const check = () => node.toggleAttribute("data-scrolls", node.scrollWidth > node.clientWidth);
  // Toggling the hint changes the box's height inside the observer callback, so later checks wait for the next frame
  // (otherwise the browser reports "ResizeObserver loop completed with undelivered notifications").
  let frame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(check);
  });
  observer.observe(node);
  observer.observe(node.firstElementChild);
  check();
  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
  };
}

/**
 * "Your real average: 9.0 km/L (rated: 12.0 km/L)" under the chart, plus whether
 * Trip Planner uses it yet. Once the average meets Trip Planner's floors it also gives L/100 km against the rated
 * figure, the full-tank range and the fuel cost per km; the monthly estimate shows whenever it meets its own floors.
 * Renders nothing with neither a measured step nor an estimate.
 * @param {{ real: { kmPerLiter: number, intervalCount: number, distanceKm: number } | null, ratedKmPerLiter: number | null,
 *   tankLiters: number | null, lbpPerLiter: number | null, estimate: { amount: number, fillUps: number, days: number } | null,
 *   currency: "USD" | "LBP" }} props
 * @returns {JSX.Element | null}
 */
function RealAverageLine({ real, ratedKmPerLiter, tankLiters, lbpPerLiter, estimate, currency }) {
  if (!real && !estimate) return null;
  const rated = Number(ratedKmPerLiter);
  const hasRated = Number.isFinite(rated) && rated > 0;
  // Trip Planner needs enough fill-ups AND enough distance (both floors). The figures derived from the real average
  // (L/100 km vs rated, range, cost per km) wait for the same floors, so a single interval never drives them.
  const trusted = real && meetsTripPlannerFloor(real);
  const tank = Number(tankLiters);
  const intervals = real && t`${real.intervalCount} measured ${real.intervalCount === 1 ? "interval" : "intervals"}`;
  const difference = trusted && hasRated ? (rated / real.kmPerLiter - 1) * 100 : null;
  return (
    <div className="fuel-log-real-average">
      {real && (
        <>
          <p className="fuel-log-real-average__figure">
            {rich("Your real average: {0}{1}", <strong>{rich("{0} km/L", formatKmPerLiter(real.kmPerLiter))}</strong>, hasRated ? t` (rated: ${formatKmPerLiter(rated)} km/L)` : t(" (no rated figure set for this car)"))}
          </p>
          <p className="fuel-log-real-average__note">
            {trusted
              ? t`Based on ${intervals} over ${formatKm(real.distanceKm)}. Trip Planner uses it for your cost estimates.`
              : t`Based on ${intervals} over ${formatKm(real.distanceKm)}. Trip Planner starts using it after ${MIN_INTERVALS_FOR_TRIP_PLANNER} full-to-full intervals and ${formatKm(MIN_DISTANCE_FOR_TRIP_PLANNER)}.`}
          </p>
        </>
      )}
      {difference !== null && Math.abs(difference) >= 1 && (
        <p className="fuel-log-real-average__note">
          {rich("You use {0} L/100 km against the rated {1} L/100 km, {2}% {3} fuel.", (100 / real.kmPerLiter).toFixed(1), (100 / rated).toFixed(1), Math.abs(difference).toFixed(0), difference > 0 ? "more" : "less")}
        </p>
      )}
      {trusted && tank > 0 && (
        <p className="fuel-log-real-average__note">{rich("Full-tank range: about {0}.", formatKm(tank * real.kmPerLiter))}</p>
      )}
      {trusted && lbpPerLiter > 0 && (
        <p className="fuel-log-real-average__note">
          {t("Fuel cost per km at this week's price:")} <Price amount={lbpPerLiter / real.kmPerLiter} currency="LBP" suffix="/km" />
        </p>
      )}
      {estimate && (
        <p className="fuel-log-real-average__note">
          {rich("Estimated monthly fuel cost: {0}, from {1} fill-ups over {2} days.", <strong><Price amount={estimate.amount} currency={currency} /></strong>, estimate.fillUps, Math.round(estimate.days))}
        </p>
      )}
    </div>
  );
}

/**
 * The chart's hover/tap detail: date, liters and cost (in the currency the
 * chart is drawn in) for one fill-up. Recharts calls this with `active` and
 * `payload` itself; `currency` is passed through from the page.
 * @param {{ active?: boolean, payload?: { payload: { date: string, liters: number, cost: number } }[], currency: "USD" | "LBP" }} props
 * @returns {JSX.Element | null}
 */
function FillUpTooltip({ active, payload, currency }) {
  if (!active || !payload?.length) return null;
  const point = payload[0].payload;
  return (
    <div className="fuel-log-chart__tooltip">
      <p className="fuel-log-chart__tooltip-date">{formatFillDate(point.date)}</p>
      <p>{t`${formatLiters(point.liters)} L`}</p>
      <p>{formatMoney(point.cost, currency)}</p>
    </div>
  );
}

/** "2005 Mercedes-Benz C230 Kompressor" — the car as the user knows it. */
function carLabel(car) {
  return keepOrder([car.year, car.make, car.model].filter(Boolean).join(" "));
}

/**
 * Fuel Log screen: the user's cars (switchable), an add-a-fill-up form, and the
 * selected car's fill-ups with the price per liter of each; each fill-up can be
 * corrected in the form or deleted after confirmation.
 * @returns {JSX.Element}
 */
function FuelLogPage() {
  const { user, session } = useAuth();
  const { setActiveCarId, selectInitialCar } = useActiveCar();
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const [cars, setCars] = useState([]);
  const [loadingCars, setLoadingCars] = useState(true);
  const [selectedCarId, setSelectedCarId] = useState("");

  // The most recently loaded log, tagged with the car it belongs to. It counts
  // as "loading" until it is for the selected car (see `entries` below).
  const [loaded, setLoaded] = useState({ carId: "", entries: [], error: "" });

  const draft = useRef(null);
  const [editingId, setEditingId] = useState(null);
  const [fullTank, setFullTank] = useState(false);
  const [historyMonth, setHistoryMonth] = useState("");
  const [date, setDate] = useState(todayLocal());
  const [liters, setLiters] = useState("");
  const [cost, setCost] = useState("");
  // CAR-61: raw digits from FormattedNumberInput; "" = not given (optional).
  const [odometer, setOdometer] = useState("");
  // CAR-61: an out-of-order reading's warning, shown with a "Save anyway" button.
  // Cleared whenever the reading, the date or the car changes, so a confirmation
  // only ever applies to the exact reading it was shown for.
  const [orderWarning, setOrderWarning] = useState("");
  // Step 2 camera scans: a scanned price per liter far from today's fuel
  // price, or liters above the car's own tank capacity. Same "Save
  // anyway" pattern as orderWarning above -- cleared whenever the field
  // they're about changes, so a confirmation only ever applies to the
  // exact values it was shown for.
  const [priceWarning, setPriceWarning] = useState("");
  const [tankWarning, setTankWarning] = useState("");
  // Dashboard fix: saving without an odometer asks "Skip the odometer?" first. The prompt is remembered as a snapshot
  // of the form it was shown for and counts only while the form still matches it, so editing any field (or switching
  // car) drops it with no clearing code at each input.
  const [skipFor, setSkipFor] = useState(null);
  const { currency: primaryCurrency } = useCurrency();
  // null = the user hasn't chosen here, so the form follows the header toggle.
  const [chosenCurrency, setChosenCurrency] = useState(null);
  const currency = chosenCurrency ?? primaryCurrency;
  const skipKey = [selectedCarId, editingId, date, liters, cost, currency, odometer, fullTank].join("|");
  const skipWarning = skipFor === skipKey;
  // Same snapshot pattern as skipFor: the duplicate prompt counts only while the form still matches it.
  const [duplicateFor, setDuplicateFor] = useState(null);
  const duplicateWarning = duplicateFor === skipKey;
  useEffect(() => {
    // Optional call: jsdom has no scrollIntoView. Instant (no smooth scroll), so there is no motion to reduce.
    if (skipWarning) skipPromptRef.current?.scrollIntoView?.({ block: "center" });
  }, [skipWarning]);
  const [fieldErrors, setFieldErrors] = useState({});
  const [saveError, setSaveError] = useState("");
  // QA fix: scrolls the first message in the form into view when a tap on Add Fill-Up stops with one (see lib/scrollToAlert.js).
  const scrollToAlert = useScrollToAlert();
  const formRef = useRef(null);
  const panelRef = useRef(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  // PLAN-07: `saving` only disables the button after a re-render; this ref stops a second call in the same tick.
  const savingRef = useRef(false);
  // PLAN-05: the row whose "Delete this fill-up?" confirm is open, and the outcome shown above the table.
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const deletingRef = useRef(false);
  const [deleteError, setDeleteError] = useState("");
  const [deleteNotice, setDeleteNotice] = useState("");
  const historyRef = useRef(null);
  const deleteNoticeRef = useRef(null);

  const [scanPumpLoading, setScanPumpLoading] = useState(false);
  const [scanPumpError, setScanPumpError] = useState("");
  const [scanOdometerLoading, setScanOdometerLoading] = useState(false);
  const [scanOdometerError, setScanOdometerError] = useState("");
  // Today's known fuel price (LBP/L), used only to word the price-per-liter
  // warning above -- null (the warning then never fires) until it loads,
  // and silently stays null if the lookup fails: this is a plausibility
  // hint, never something that should block the page.
  const [fuelPrices, setFuelPrices] = useState(undefined);

  // The "Skip the odometer?" prompt sits under the Odometer field, above the scan card and the submit button, so on a phone
  // it can be off screen when Add Fill-Up is tapped; it is scrolled into view when it appears.
  const skipPromptRef = useRef(null);
  const scanPumpInputRef = useRef(null);
  const scanOdometerInputRef = useRef(null);
  // Read inside the scan handlers' async success path instead of the
  // closed-over liters/cost/odometer, so a value the user typed while a
  // scan was in flight is never clobbered by a stale "was it empty"
  // check (same pattern as CarOnboardingPage's formRef).
  const fieldsRef = useRef({ liters, cost, odometer });
  fieldsRef.current = { liters, cost, odometer };

  const selectedCar = cars.find((car) => car.id === selectedCarId) ?? null;
  // null = still loading this car's fill-ups (nothing loaded for it yet).
  const showingSelectedCar = loaded.carId === selectedCarId;
  const entries = showingSelectedCar ? loaded.entries : null;
  const loadError = showingSelectedCar ? loaded.error : "";
  const currentMonth = todayLocal().slice(0, 7);
  const months = [...new Set([currentMonth, ...(entries ?? []).map(row => row.filled_at.slice(0, 7))])].sort().reverse();
  const month = months.includes(historyMonth) ? historyMonth : currentMonth;
  const visible = (entries ?? []).filter(row => row.filled_at.slice(0, 7) === month);
  const chartPoints = fillUpChartPoints(visible, primaryCurrency);
  const volume = chartPoints.reduce((sum, point) => sum + point.liters, 0);
  const spent = chartPoints.reduce((sum, point) => sum + point.cost, 0);
  // CAR-61: every figure below comes from the selected car's own entries only.
  const efficiencies = entries ? stepDispositions(entries) : new Map();
  const real = entries ? realEfficiency(entries) : null;
  const others = editingId ? entries?.filter(row => row.id !== editingId) : entries;
  const editedAt = editingId ? entries?.find(row => row.id === editingId)?.created_at : undefined;
  const sinceLast = others ? distanceSincePrevious(odometer, date, others, liters, editedAt) : null;
  const previousMonth = new Date(month + "-01T00:00:00Z");
  previousMonth.setUTCMonth(previousMonth.getUTCMonth() - 1);
  const previousKey = previousMonth.toISOString().slice(0, 7);
  const previousPoints = fillUpChartPoints(
    (entries ?? []).filter(row => row.filled_at.startsWith(previousKey)), primaryCurrency,
  );
  const priorSpend = previousPoints.reduce((sum, point) => sum + point.cost, 0);
  const trend = entries && consumptionTrend(entries, month);
  const change = trend?.baseline ? (trend.current / trend.baseline - 1) * 100 : null;
  const grade = priceBucketForFuelType(selectedCar?.fuel_type, selectedCar?.preferred_fuel_grade);
  const priceInfo = fuelPrices?.details?.[grade];
  // Smart fill-up: with only liters or only cost typed, offer the other at the published price for that date.
  const quote = grade ? publishedPriceOn(fuelPrices?.history?.[grade] ?? [], date) : null;
  const suggestion = suggestFillUp({ liters, cost, currency }, quote?.lbp_per_liter);

  useEffect(() => {
    if (!user) return;

    let cancelled = false;

    async function loadCars() {
      setLoadingCars(true);
      const { data } = await supabase
        .from("cars")
        .select("id, make, model, year, fuel_type, preferred_fuel_grade, fuel_efficiency, fuel_tank_capacity_liters")
        .eq("user_id", user.id)
        .order("created_at", { ascending: true });

      if (cancelled) return;
      const loaded = data ?? [];
      setCars(loaded);
      // CAR-70: start on the active car (else the first) and report it, so the theme matches.
      setSelectedCarId(selectInitialCar(loaded));
      setLoadingCars(false);
    }

    loadCars();
    return () => {
      cancelled = true;
    };
  }, [user, selectInitialCar]);

  // Load the selected car's fill-ups. The cleanup flags this run as stale, so a
  // response that arrives after the user picked another car is ignored.
  useEffect(() => {
    if (!selectedCarId) return undefined;

    let stale = false;

    async function loadEntries() {
      const { data, error } = await supabase
        .from("fuel_logs")
        .select(ENTRY_COLUMNS)
        .eq("car_id", selectedCarId)
        .order("filled_at", { ascending: false });

      if (stale) return;
      if (error) {
        setLoaded({
          carId: selectedCarId,
          entries: [],
          error: describeActionError(error, t("Could not load your fill-ups. Please try again.")),
        });
        return;
      }
      setLoaded({ carId: selectedCarId, entries: sortFillUps(data ?? []), error: "" });
    }

    loadEntries();
    return () => {
      stale = true;
    };
  }, [selectedCarId]);

  // Price history is optional. A failed lookup never blocks logging a fill-up.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;

    apiFetch("/trip-planner/fuel-prices?history=true", { accessToken: sessionRef.current?.access_token })
      .then((result) => {
        if (!cancelled) setFuelPrices(result);
      })
      .catch(() => {
        if (!cancelled) setFuelPrices(null);
      });

    return () => {
      cancelled = true;
    };
  }, [user]);

  // Restore any unfinished new entry after an edit or cancellation.
  function loadForm(entry = null) {
    if (entry) {
      draft.current = { filled_at: date, liters, cost_amount: cost, cost_currency: chosenCurrency,
        odometer_km: odometer, full_tank: fullTank };
    }
    const values = entry ?? draft.current;
    if (!entry) draft.current = null;
    setEditingId(entry?.id ?? null);
    setDate(values?.filled_at ?? todayLocal());
    setLiters(String(values?.liters ?? ""));
    setCost(String(values?.cost_amount ?? ""));
    setChosenCurrency(values?.cost_currency ?? null);
    setOdometer(String(values?.odometer_km ?? ""));
    setFullTank(Boolean(values?.full_tank));
    setSaved(false);
    setFieldErrors({});
    setSaveError("");
    setOrderWarning("");
    setPriceWarning("");
    setTankWarning("");
    setSkipFor(null);
    setDeleteNotice("");
    setDeleteError("");
    setConfirmDeleteId(null);
    setScanPumpError("");
    setScanOdometerError("");
    if (entry) openPanel();
  }

  /**
   * Opens the fill-up panel (a modal <dialog>, so focus stays inside it and Escape closes it) and focuses a field.
   * @param {string} [fieldId] - the id of the field to focus.
   */
  function openPanel(fieldId = "fillDate") {
    if (!panelRef.current?.open) panelRef.current?.showModal();
    formRef.current?.querySelector(`#${fieldId}`)?.focus();
  }

  /** Closes the panel. An edit in progress is dropped and any unfinished new entry restored, as "Cancel edit" did. */
  function closePanel() {
    if (editingId) loadForm();
    panelRef.current?.close();
  }

  function handleCarChange(carId) {
    if (editingId) loadForm();
    setHistoryMonth("");
    setFullTank(false);
    setSelectedCarId(carId);
    setFieldErrors({});
    setSaveError("");
    setSaved(false);
    setOrderWarning("");
    setConfirmDeleteId(null);
    setDeleteError("");
    setDeleteNotice("");
    setActiveCarId(carId, cars.find((car) => car.id === carId)?.make);
  }

  /**
   * PLAN-05: deletes one fill-up the user has confirmed, then drops it from the list held on screen (only if that
   * list is still this car's), so every figure recomputes without a reload. Row-level security filters a refused
   * delete instead of raising an error, so the deleted row is asked back and an empty reply counts as a refusal;
   * either way the row stays and a plain message is shown above the table. On success, keyboard focus moves to the
   * "deleted" message, since the focused button has just left the page with its row.
   * @param {{ id: string, filled_at: string }} entry - the fill-up to delete.
   * @returns {Promise<void>}
   */
  async function handleDelete(entry) {
    if (deletingRef.current) return;
    deletingRef.current = true;
    const carId = selectedCarId;
    setDeleteError("");
    setDeleteNotice("");
    setDeleting(true);
    try {
      const { data, error } = await supabase.from("fuel_logs").delete().eq("id", entry.id).select("id");
      if (error || !data?.length) {
        setDeleteError(describeActionError(error, DELETE_FAILED));
        scrollToAlert(historyRef.current);
        return;
      }
      flushSync(() => {
        setLoaded((previous) =>
          previous.carId === carId
            ? { ...previous, entries: previous.entries.filter((row) => row.id !== entry.id) }
            : previous,
        );
        setConfirmDeleteId(null);
        setDeleteNotice(t`Fill-up of ${formatFillDate(entry.filled_at)} deleted.`);
      });
      deleteNoticeRef.current?.focus();
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  }

  /** @param {import('react').FormEvent} event */
  async function handleSubmit(event) {
    event.preventDefault();
    await save({});
  }

  /**
   * Validates and saves the fill-up. A scanned-looking issue (price per liter far
   * from today's fuel price, liters over the car's tank capacity, or a reading out
   * of order) first shows a warning with its own "Save anyway" button, which calls
   * this again with its own `confirmed*: true` plus every earlier one -- checked in this fixed order, so confirming one
   * still re-checks (and can still stop on) the next, but never sends the user back to a warning already confirmed
   * (warnings clear when their field changes, so earlier confirmations still match). Last in that order, a fill-up with no odometer
   * reading asks "Skip the odometer?" (`confirmedSkip`); the reading stays optional and nothing is blocked. Just before
   * it, a fill-up matching one already logged for this car (same date, liters, cost and currency) asks "Already logged?"
   * (`confirmedDuplicate`), so a double entry is caught.
   * @param {{ confirmedPrice?: boolean, confirmedTank?: boolean, confirmedOrder?: boolean, confirmedDuplicate?: boolean, confirmedSkip?: boolean }} options
   * @returns {Promise<void>}
   */
  async function save({
    confirmedPrice = false, confirmedTank = false, confirmedOrder = false, confirmedDuplicate = false, confirmedSkip = false,
  } = {}) {
    if (savingRef.current) return;
    savingRef.current = true;
    try {
      setSaveError("");
      setSaved(false);

      const errors = getFillUpErrors({ date, liters, cost });
      if (fullTank && !odometer) errors.odometer = t("Enter the odometer reading for a full tank.");
      if (odometer !== "") {
        // A reading is checked against this car's other readings; until they've
        // loaded, there is nothing to check it against, so don't save blind.
        const odometerError =
          entries === null
            ? t("Still loading this car's fill-ups. Try again in a moment.")
            : getOdometerError(odometer);
        if (odometerError) errors.odometer = odometerError;
      }
      setFieldErrors(errors);
      if (Object.keys(errors).length > 0) {
        setOrderWarning("");
        setPriceWarning("");
        setTankWarning("");
        scrollToAlert(formRef.current);
        return;
      }

      if (!confirmedPrice && date === todayLocal()) {
        const currentFuelPriceLbp = priceInfo?.stale ? null : fuelPrices?.prices?.[grade]?.lbp_per_liter;
        const warning = getPricePerLiterWarning(liters, cost, currency, currentFuelPriceLbp);
        if (warning) {
          setPriceWarning(warning);
          scrollToAlert(formRef.current);
          return;
        }
      }
      setPriceWarning("");

      if (!confirmedTank) {
        const warning = getTankCapacityWarning(liters, selectedCar?.fuel_tank_capacity_liters);
        if (warning) {
          setTankWarning(warning);
          scrollToAlert(formRef.current);
          return;
        }
      }
      setTankWarning("");

      if (odometer !== "" && !confirmedOrder) {
        const warning = getOdometerOrderWarning(odometer, date, others, { createdAt: editedAt });
        if (warning) {
          setOrderWarning(warning);
          scrollToAlert(formRef.current);
          return;
        }
      }
      setOrderWarning("");

      if (!confirmedDuplicate && findDuplicateFillUp({ date, liters, cost, currency }, others)) {
        setDuplicateFor(skipKey);
        scrollToAlert(formRef.current);
        return;
      }
      setDuplicateFor(null);

      if (odometer === "" && !confirmedSkip) {
        setSkipFor(skipKey);
        return;
      }
      setSkipFor(null);

      const carId = selectedCarId;
      const fields = {
        filled_at: date,
        liters: Number(liters),
        cost_amount: Number(cost),
        cost_currency: currency,
      };
      if (editingId || fullTank) fields.full_tank = fullTank;
      if (editingId || odometer !== "") fields.odometer_km = odometer === "" ? null : Number(odometer);

      setSaving(true);
      const table = supabase.from("fuel_logs");
      const mutation = editingId
        ? table.update(fields).eq("id", editingId).eq("car_id", carId).eq("user_id", user.id)
        : table.insert({ ...fields, user_id: user.id, car_id: carId });
      const { data, error } = await mutation.select(ENTRY_COLUMNS).single();

      if (error || !data) {
        setSaveError(error ? describeSaveError(error) : t("Could not save this fill-up. Reload and try again."));
        scrollToAlert(formRef.current);
        return;
      }

      // Add the row to the log it belongs to; if the log now held is another
      // car's (the user switched while this saved), leave it alone.
      setLoaded((previous) =>
        previous.carId === carId
          ? { ...previous, entries: sortFillUps([...previous.entries.filter(item => item.id !== data.id), data]) }
          : previous,
      );
      if (editingId) {
        loadForm();
        setHistoryMonth(date.slice(0, 7));
      } else {
        setLiters("");
        setCost("");
        setOdometer("");
        setFullTank(false);
        setHistoryMonth("");
        setDate(todayLocal());
      }
      setSaved(editingId ? t("Fill-up updated.") : t("Fill-up added."));
      panelRef.current?.close();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  /**
   * Handles a pump photo picked via the "Scan Pump" button (Step 2). Fills
   * Liters and Cost (and the currency selector, if a currency was read off
   * the photo -- needed so the filled Cost number isn't mislabeled) only
   * when they're currently empty, so a value the user typed is never
   * overwritten. Never saves anything itself -- the user still
   * reviews and submits the form.
   * @param {import('react').ChangeEvent<HTMLInputElement>} event
   */
  async function handleScanPumpFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    setScanPumpError("");
    const clientError = getPhotoFileError(file);
    if (clientError) {
      setScanPumpError(clientError);
      if (scanPumpInputRef.current) scanPumpInputRef.current.value = "";
      return;
    }

    setScanPumpLoading(true);
    try {
      const result = await scanPhoto("/fuel-log/scan-pump", file, sessionRef.current?.access_token);

      if (!result.readable) {
        setScanPumpError(t("Couldn't read that as a pump display. Try a clearer photo, or enter it manually below."));
        return;
      }

      const current = fieldsRef.current;
      if (!current.liters && result.liters != null) setLiters(String(result.liters));
      if (!current.cost && result.total_price != null) {
        setCost(String(result.total_price));
        if (result.currency) setChosenCurrency(result.currency);
      }
      setPriceWarning("");
      setTankWarning("");
    } catch (error) {
      setScanPumpError(describeApiFetchError(error));
    } finally {
      setScanPumpLoading(false);
      if (scanPumpInputRef.current) scanPumpInputRef.current.value = "";
    }
  }

  /**
   * Handles an odometer photo picked via the "Scan Odometer" button (Step
   * 2). Fills the Odometer field only when it's currently empty. Never
   * saves anything itself.
   * @param {import('react').ChangeEvent<HTMLInputElement>} event
   */
  async function handleScanOdometerFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    setScanOdometerError("");
    const clientError = getPhotoFileError(file);
    if (clientError) {
      setScanOdometerError(clientError);
      if (scanOdometerInputRef.current) scanOdometerInputRef.current.value = "";
      return;
    }

    setScanOdometerLoading(true);
    try {
      const result = await scanPhoto("/fuel-log/scan-odometer", file, sessionRef.current?.access_token);

      if (!result.readable) {
        setScanOdometerError(t("Couldn't read that as an odometer display. Try a clearer photo, or enter it manually below."));
        return;
      }

      if (!fieldsRef.current.odometer && result.odometer_km != null) {
        setOdometer(String(result.odometer_km));
        setOrderWarning("");
      }
    } catch (error) {
      setScanOdometerError(describeApiFetchError(error));
    } finally {
      setScanOdometerLoading(false);
      if (scanOdometerInputRef.current) scanOdometerInputRef.current.value = "";
    }
  }

  if (loadingCars) {
    return (
      <PageShell art="06-fuel-log">
        <p role="status" className="sr-only">{t("Loading your cars...")}</p>
        <div className="skeleton-stack" aria-hidden="true">
          <div className="skeleton-bar skeleton-bar--w-40 skeleton-bar--h-md" />
          <div className="skeleton-bar skeleton-bar--card" />
        </div>
      </PageShell>
    );
  }

  if (cars.length === 0) {
    return (
      <PageShell art="06-fuel-log" description={t("Add a car before logging fill-ups. Each fill-up belongs to one car.")}>
        <Link className="btn-primary" to="/cars/new">
          {t("Add Your Car")}
        </Link>
        <WeeklyPrices data={fuelPrices} />
      </PageShell>
    );
  }

  const label = selectedCar ? carLabel(selectedCar) : "";

  return (
    <PageShell art="06-fuel-log">
      <div className="fuel-vehicle">
        {cars.length > 1 ? (
          <div className="form-field">
            <label htmlFor="fuelLogCarId">{t("Car")}</label>
            <select
              id="fuelLogCarId"
              disabled={Boolean(editingId) && saving}
              value={selectedCarId}
              onChange={(event) => handleCarChange(event.target.value)}
            >
              {cars.map((carOption) => (
                <option key={carOption.id} value={carOption.id}>
                  {carLabel(carOption)}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <p className="fuel-log-car-name">{label}</p>
        )}
        <button type="button" className="btn-primary" onClick={() => openPanel()}>{t("Log a fill-up")}</button>
      </div>
      {saved && (
        <p role="status" className="fuel-log-saved">{saved}</p>
      )}
      <WeeklyPrices key={selectedCarId} data={fuelPrices} car={selectedCar}
        grade={grade} entries={loadError ? null : entries} currentMonth={currentMonth} />

      {/* The form lives in a modal panel: slid in from the right on desktop, full screen on a phone (see
          weeklyPrices.css). It stays mounted while closed, so a half-typed fill-up survives closing it. */}
      <dialog
        ref={panelRef}
        className="fuel-panel"
        aria-labelledby="fuelPanelTitle"
        onCancel={(event) => {
          // Escape: the browser closes the panel; an edit in progress is dropped like "Cancel edit". Never mid-save
          // (the ref, since `saving` lags a render): a failed save's message must stay on screen.
          if (savingRef.current) {
            event.preventDefault();
            return;
          }
          if (editingId) loadForm();
        }}
      >
      <div className="route-params-card">
        <div className="fuel-panel__head">
          <h2 id="fuelPanelTitle" className="form-section-label">
            {editingId ? t("Edit fill-up") : t("Log a fill-up")}{label ? ` · ${label}` : ""}
          </h2>
          <button type="button" className="maintenance-link-btn" disabled={saving} onClick={closePanel}>
            {t("Close")}
          </button>
        </div>

        <form ref={formRef} onSubmit={handleSubmit} noValidate className="car-form">
          <div className="form-field">
            <label htmlFor="fillDate">{t("Date *")}</label>
            <input
              id="fillDate"
              type="date"
              max={todayLocal()}
              min={LIMITS.MIN_FILL_DATE}
              value={date}
              aria-invalid={fieldErrors.date ? "true" : undefined}
              onChange={(event) => {
                setDate(event.target.value);
                setOrderWarning("");
              }}
            />
            {fieldErrors.date && (
              <p role="alert" className="auth-form__error">{fieldErrors.date}</p>
            )}
          </div>

          <div className="form-field">
            <label htmlFor="fillLiters">{t("Liters *")}</label>
            <input
              id="fillLiters"
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0"
              placeholder={t("e.g. 19.6")}
              value={liters}
              aria-invalid={fieldErrors.liters ? "true" : undefined}
              onChange={(event) => {
                setLiters(event.target.value);
                setPriceWarning("");
                setTankWarning("");
              }}
            />
            {fieldErrors.liters && (
              <p role="alert" className="auth-form__error">{fieldErrors.liters}</p>
            )}
            {tankWarning && (
              <div role="alert" className="fuel-log-order-warning">
                <p>{tankWarning}</p>
                <button
                  type="button"
                  className="fuel-log-order-warning__btn"
                  disabled={saving}
                  onClick={() => save({ confirmedPrice: true, confirmedTank: true })}
                >
                  {t("Save anyway")}
                </button>
              </div>
            )}
          </div>

          <div className="form-field">
            <label htmlFor="fillCost">{t("Cost *")}</label>
            <div className="fuel-log-cost-row">
              <input
                id="fillCost"
                type="number"
                inputMode="decimal"
                step="any"
                min="0"
                placeholder={t("e.g. 30")}
                value={cost}
                aria-invalid={fieldErrors.cost ? "true" : undefined}
                onChange={(event) => {
                  setCost(event.target.value);
                  setPriceWarning("");
                }}
              />
              <select
                aria-label={t("Currency of the cost")}
                value={currency}
                onChange={(event) => {
                  setChosenCurrency(event.target.value);
                  setPriceWarning("");
                }}
              >
                {CURRENCIES.map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </select>
            </div>
            {fieldErrors.cost && (
              <p role="alert" className="auth-form__error">{fieldErrors.cost}</p>
            )}
            {suggestion && (
              <p className="form-hint">
                {rich("At the published {0} price for {1}: {2}. {3}", GASOLINE_GRADES[grade] ?? t("diesel"), formatFillDate(quote.date), <strong>
                  {suggestion.field === "cost"
                    ? <Price amount={Number(suggestion.value)} currency={currency} />
                    : t`${formatLiters(suggestion.value)} L`}
                </strong>, <button
                  type="button"
                  className="maintenance-link-btn"
                  onClick={() => {
                    (suggestion.field === "cost" ? setCost : setLiters)(suggestion.value);
                    setPriceWarning("");
                    setTankWarning("");
                  }}
                >
                  {rich("Fill in {0}", suggestion.field === "cost" ? t("cost") : t("liters"))}
                </button>)}
              </p>
            )}
            {priceWarning && (
              <div role="alert" className="fuel-log-order-warning">
                <p>{priceWarning}</p>
                <button
                  type="button"
                  className="fuel-log-order-warning__btn"
                  disabled={saving}
                  onClick={() => save({ confirmedPrice: true })}
                >
                  {t("Save anyway")}
                </button>
              </div>
            )}
          </div>

          {/* One notice for both scans; each file input points at it with aria-describedby. */}
          <p id="scanPhotoNotice" className="camera-privacy-note">{GEMINI_PRIVACY_NOTICE}</p>

          <div className="scan-card scan-card--compact">
            <span className="scan-card__icon" aria-hidden="true"><Camera size={22} /></span>
            <div className="scan-card__text">
              <p className="scan-card__title">{t("Scan the Pump")}</p>
              <p className="scan-card__desc">{t("Fills in Liters and Cost from a photo of the pump's display.")}</p>
              {scanPumpLoading && (
                <p role="status" className="spec-loading">
                  <span className="spec-loading__spinner" aria-hidden="true" />
                  {t("Reading pump photo…")}
                </p>
              )}
              {scanPumpError && <p role="alert" className="auth-form__error">{scanPumpError}</p>}
            </div>
            <label
              className={`btn-accent scan-card__button${scanPumpLoading ? " btn-accent--loading" : ""}`}
              htmlFor="scanPumpFile"
            >
              {scanPumpLoading ? t("Reading…") : t("Scan Pump")}
            </label>
            <input
              id="scanPumpFile"
              ref={scanPumpInputRef}
              className="sr-only"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              capture="environment"
              disabled={scanPumpLoading}
              aria-describedby="scanPhotoNotice"
              onChange={handleScanPumpFile}
            />
          </div>

          <div className="form-field">
            <label className="fuel-full">
              <input type="checkbox" checked={fullTank} onChange={event => setFullTank(event.target.checked)} />
              {t("Filled to full")}
            </label>
            <p className="form-field__hint">{t("Mark only a full tank. Log every top-up between full tanks for accurate km/L.")}</p>
            <label htmlFor="fillOdometer">{t("Odometer (km)")}</label>
            <FormattedNumberInput
              id="fillOdometer"
              placeholder={t("e.g. 84,250 (optional)")}
              value={odometer}
              aria-invalid={fieldErrors.odometer ? "true" : undefined}
              aria-describedby="fillOdometerHint"
              onChange={(raw) => {
                setOdometer(raw);
                setOrderWarning("");
              }}
            />
            {fieldErrors.odometer ? (
              <p role="alert" className="auth-form__error">{fieldErrors.odometer}</p>
            ) : orderWarning ? (
              <div role="alert" className="fuel-log-order-warning">
                <p>{orderWarning}</p>
                <button
                  type="button"
                  className="fuel-log-order-warning__btn"
                  disabled={saving}
                  onClick={() => save({ confirmedPrice: true, confirmedTank: true, confirmedOrder: true })}
                >
                  {t("Save anyway")}
                </button>
              </div>
            ) : skipWarning ? (
              <div ref={skipPromptRef} role="alert" className="fuel-log-order-warning">
                <p>{t("Skip the odometer? Fuel economy and service reminders need it.")}</p>
                {/* Every earlier check already passed or was confirmed for these exact values (see skipKey). */}
                <button
                  type="button"
                  className="fuel-log-order-warning__btn"
                  disabled={saving}
                  onClick={() => save({
                    confirmedPrice: true, confirmedTank: true, confirmedOrder: true, confirmedDuplicate: true, confirmedSkip: true,
                  })}
                >
                  {t("Save without odometer")}
                </button>
              </div>
            ) : sinceLast ? (
              <p
                id="fillOdometerHint"
                className={`form-hint${sinceLast.implausible ? " form-hint--warning" : ""}`}
              >
                {rich("+{0} since your last reading ({1}).{2}", formatKm(sinceLast.distanceKm), formatKm(sinceLast.previousKm), sinceLast.implausible &&
                  t(" That doesn't look like a realistic distance for these liters. Check the reading or correct the earlier entry with Edit."))}
              </p>
            ) : (
              <p id="fillOdometerHint" className="form-hint">
                {t("Optional, but fuel economy and service reminders need it. The total km on your dashboard.")}
              </p>
            )}
          </div>

          <div className="scan-card scan-card--compact">
            <span className="scan-card__icon" aria-hidden="true"><Camera size={22} /></span>
            <div className="scan-card__text">
              <p className="scan-card__title">{t("Scan the Odometer")}</p>
              <p className="scan-card__desc">{t("Fills in the Odometer field from a photo of your dashboard.")}</p>
              {scanOdometerLoading && (
                <p role="status" className="spec-loading">
                  <span className="spec-loading__spinner" aria-hidden="true" />
                  {t("Reading odometer photo…")}
                </p>
              )}
              {scanOdometerError && <p role="alert" className="auth-form__error">{scanOdometerError}</p>}
            </div>
            <label
              className={`btn-accent scan-card__button${scanOdometerLoading ? " btn-accent--loading" : ""}`}
              htmlFor="scanOdometerFile"
            >
              {scanOdometerLoading ? t("Reading…") : t("Scan Odometer")}
            </label>
            <input
              id="scanOdometerFile"
              ref={scanOdometerInputRef}
              className="sr-only"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              capture="environment"
              disabled={scanOdometerLoading}
              aria-describedby="scanPhotoNotice"
              onChange={handleScanOdometerFile}
            />
          </div>

          {duplicateWarning && (
            <div role="alert" className="fuel-log-order-warning">
              <p>{rich("Already logged? This car has a fill-up on {0} with the same liters and cost.", formatFillDate(date))}</p>
              <button
                type="button"
                className="fuel-log-order-warning__btn"
                disabled={saving}
                onClick={() => save({ confirmedPrice: true, confirmedTank: true, confirmedOrder: true, confirmedDuplicate: true })}
              >
                {t("Save anyway")}
              </button>
            </div>
          )}
          {saveError && (
            <p role="alert" className="auth-form__error">{saveError}</p>
          )}

          <button className="btn-primary btn-block" type="submit" disabled={saving}>
            {saving ? t("Saving...") : editingId ? t("Save changes") : t("Add Fill-Up")}
          </button>
          {editingId && (
            <button type="button" className="maintenance-link-btn" disabled={saving || scanPumpLoading || scanOdometerLoading} onClick={closePanel}>
              {t("Cancel edit")}
            </button>
          )}
        </form>
      </div>
      </dialog>

      <RealAverageLine
        real={real}
        ratedKmPerLiter={selectedCar?.fuel_efficiency ?? null}
        tankLiters={selectedCar?.fuel_tank_capacity_liters ?? null}
        // An outdated price would give a misleading cost per km, so none is shown then.
        lbpPerLiter={priceInfo?.stale ? null : fuelPrices?.prices?.[grade]?.lbp_per_liter}
        estimate={entries ? monthlyFuelEstimate(entries, todayLocal(), primaryCurrency) : null}
        currency={primaryCurrency}
      />
      {entries?.length > 0 && (
        <section className="dashboard-section fuel-month" aria-label={t("Monthly fuel summary")}>
          <label className="form-field">
            {rich("History month{0}", <select value={month} onChange={event => {
              setHistoryMonth(event.target.value);
              setConfirmDeleteId(null);
              setDeleteError("");
              setDeleteNotice("");
            }}>
              {months.map(key => (
                <option key={key} value={key}>
                  {new Date(key + "-01T12:00:00Z").toLocaleDateString(dateLocale("en-US"), { month: "long", year: "numeric", timeZone: "UTC" })}
                </option>
              ))}
            </select>)}
          </label>
          <div><small>{t("Fill-ups")}</small><strong>{visible.length}</strong></div>
          <div><small>{t("Volume")}</small><strong>{t`${formatLiters(volume)} L`}</strong></div>
          <div><small>{t("Spent")}</small><strong><Price amount={spent} currency={primaryCurrency} /></strong></div>
          {priorSpend > 0 && (
            <div>
              <small>{month === currentMonth ? t("Month to date vs") : t("Change vs")} {previousMonth.toLocaleDateString(dateLocale("en-GB"), {
                timeZone: "UTC", month: "short", year: "numeric",
              })}</small>
              <strong>{((spent / priorSpend - 1) * 100).toFixed(1)}% · <Price amount={Math.abs(spent - priorSpend)} currency={primaryCurrency} /> {spent > priorSpend ? t("more") : spent < priorSpend ? t("less") : t("change")}</strong>
            </div>
          )}
          {trend && (
            <div>
              <small>{rich("Latest interval · {0}", formatFillDate(trend.date))}</small>
              <strong>{rich("{0} L/100 km", trend.current.toFixed(1))}</strong>
              {change !== null && <span>{rich("{0}{1}% vs previous 3 intervals", change > 0 ? "+" : "", change.toFixed(1))}</span>}
              {change >= 20 && <p className="auth-form__error">{t("Higher consumption than usual. Check for missing top-ups or incorrect readings.")}</p>}
            </div>
          )}
          {volume > 0 && <div><small>{t("Average price")}</small><strong><Price amount={spent / volume} currency={primaryCurrency} suffix="/L" /></strong></div>}
        </section>
      )}
      {chartPoints.length > 0 && (
        <section className="dashboard-section fuel-log-chart" aria-label={t("Fill-up history chart")}>
          <h2>{rich("Fill-Up History{0}", label ? t` for ${label}` : "")}</h2>
          <p className="fuel-log-chart__caption">
            {rich("Liters filled at each fill-up. Hover or tap a bar for the date, liters and cost, in {0}.", primaryCurrency)}
          </p>
          <div className="fuel-log-chart__wrap">
            <ResponsiveContainer style={{ direction: "ltr" }} width="100%" height={220}>
              <BarChart data={chartPoints} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" />
                <XAxis
                  dataKey="date"
                  tickFormatter={formatFillDate}
                  tick={{ fontSize: 12, fill: "var(--color-text-muted)" }}
                />
                <YAxis
                  tickFormatter={(value) => `${t`${formatLiters(value)} L`}`}
                  width={60}
                  tick={{ fontSize: 12, fill: "var(--color-text-muted)" }}
                />
                <Tooltip
                  content={(tooltipProps) => <FillUpTooltip {...tooltipProps} currency={primaryCurrency} />}
                  cursor={{ fill: "var(--color-border)", opacity: 0.4 }}
                />
                <Bar dataKey="liters" fill="var(--color-primary)" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>

        </section>
      )}

      <section className="dashboard-section" aria-label={t("Fill-up history")} ref={historyRef}>
        {deleteError && <p role="alert" className="auth-form__error">{deleteError}</p>}
        {deleteNotice && <p role="status" className="fuel-log-saved" tabIndex={-1} ref={deleteNoticeRef}>{deleteNotice}</p>}

        {entries === null ? (
          <p>{t("Loading fill-ups...")}</p>
        ) : loadError ? (
          <p role="alert" className="auth-form__error">{loadError}</p>
        ) : entries.length === 0 ? (
          <div className="fuel-log-empty">
            <p className="fuel-log-empty__title">{t("No fill-ups logged yet")}</p>
            <p>
              {t("Every time you fill up, log the date, liters and cost to see what you really pay per liter.")}
            </p>
            <button
              type="button"
              className="btn-primary"
              onClick={() => openPanel("fillLiters")}
            >
              {t("Add your first fill-up")}
            </button>
          </div>
        ) : !visible.length ? (
          <p className="fuel-log-empty">{t("No fill-ups this month. Choose another month to view earlier records.")}</p>
        ) : (
          // CAR-72: a scrolling region must be reachable by keyboard, with a name
          // (not "Fill-up history": the section around it already has that one).
          <div className="fuel-log-table-wrap fill-ups" role="region" aria-label={t("Fill-up history table")} tabIndex={0} ref={watchOverflow}>
            {/* The explicit roles keep the table semantics where the phone layout changes the elements' display (fuelLogHistory.css). */}
            <table className="fuel-log-table" role="table">
              <caption className="sr-only">{rich("Fill-ups{0}, newest first", label ? t` for ${label}` : "")}</caption>
              <thead role="rowgroup">
                <tr role="row">
                  <th scope="col" role="columnheader">{t("Date")}</th>
                  <th scope="col" role="columnheader">{t("Liters")}</th>
                  <th scope="col" role="columnheader">{t("Cost")}</th>
                  <th scope="col" role="columnheader">{t("Price per liter")}</th>
                  <th scope="col" role="columnheader">{t("Price per 20 L")}</th>
                  <th scope="col" role="columnheader">{t("Odometer")}</th>
                  <th scope="col" role="columnheader">{t("km/L")}</th>
                  <th scope="col" role="columnheader"><span className="sr-only">{t("Actions")}</span></th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                {visible.map((entry) => {
                  const perLiter = pricePerLiter(entry);
                  const per20Liters = pricePer20Liters(entry);
                  const reading = readingOf(entry);
                  const interval = efficiencies.get(entry.id);
                  return (
                    <tr key={entry.id} role="row">
                      <td role="cell" data-label={t("Date")}>{formatFillDate(entry.filled_at)}</td>
                      <td role="cell" data-label={t("Liters")}>{t`${formatLiters(entry.liters)} L`}</td>
                      <td role="cell" data-label={t("Cost")}>
                        <Price amount={Number(entry.cost_amount)} currency={entry.cost_currency} />
                      </td>
                      <td role="cell" data-label={t("Price per liter")} className={perLiter == null ? "fuel-log-table__none" : undefined}>
                        {perLiter == null ? (
                          "-"
                        ) : (
                          <Price amount={perLiter} currency={entry.cost_currency} suffix="/L" />
                        )}
                      </td>
                      <td role="cell" data-label={t("Price per 20 L")} className={per20Liters == null ? "fuel-log-table__none" : undefined}>
                        {per20Liters == null ? (
                          "-"
                        ) : (
                          <Price amount={per20Liters} currency={entry.cost_currency} suffix="/20 L" />
                        )}
                      </td>
                      <td role="cell" data-label={t("Odometer")} className={reading == null ? "fuel-log-table__none" : undefined}>{reading == null ? "-" : formatKm(reading)}</td>
                      <td role="cell" data-label={t("km/L")}>
                        {!interval ? (
                          "-"
                        ) : interval.status === STEP_STATUS.IN_RANGE ? (
                          formatKmPerLiter(interval.kmPerLiter)
                        ) : interval.status === STEP_STATUS.MERGED ? (
                          <span
                            className="fuel-log-merged-step"
                            title={t("Counted as part of a partial fill in your average.")}
                          >
                            -
                          </span>
                        ) : (
                          <span
                            className="fuel-log-check-reading"
                            title={t("Outside a realistic range (2 to 40 km/L). Check these odometer readings; this one isn't counted in your average.")}
                          >
                            {t("- (check reading)")}
                          </span>
                        )}
                      </td>
                      <td role="cell">
                        {confirmDeleteId === entry.id ? (
                          <span role="alert" className="costs-confirm">
                            {rich("Delete this fill-up? <0>Delete</0> <1>Keep it</1>", <button
                              type="button"
                              className="maintenance-danger-btn"
                              disabled={deleting}
                              onClick={(event) => {
                                if (event.detail > 1) return;
                                handleDelete(entry);
                              }} />, <button
                              type="button"
                              className="maintenance-link-btn"
                              autoFocus
                              onClick={(event) => {
                                const cell = event.currentTarget.closest("td");
                                flushSync(() => setConfirmDeleteId(null));
                                cell.querySelector(".maintenance-link-btn--danger")?.focus();
                              }} />)}
                          </span>
                        ) : (
                          <>
                          {entry.full_tank && <small>{rich("Full tank{0}", <span aria-hidden="true" className="fuel-log-table__dot"> ·</span>)} </small>}
                          <button type="button" className="maintenance-link-btn"
                            disabled={Boolean(editingId) || deleting || saving || scanPumpLoading || scanOdometerLoading}
                            aria-label={t`Edit the fill-up of ${formatFillDate(entry.filled_at)}`}
                            onClick={() => loadForm(entry)}>{t("Edit")}</button>{" "}
                          <button
                            type="button"
                            disabled={Boolean(editingId) || saving}
                            className="maintenance-link-btn maintenance-link-btn--danger"
                            aria-label={t`Delete the fill-up of ${formatFillDate(entry.filled_at)}`}
                            onClick={() => setConfirmDeleteId(entry.id)}
                          >
                            {t("Delete")}
                          </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="fuel-log-table__caption">
              {t("Each km/L figure covers the distance since the previous confirmed full tank, including all top-ups. The average uses completed intervals across all months.")}
            </p>
          </div>
        )}
      </section>
    </PageShell>
  );
}

export default FuelLogPage;
