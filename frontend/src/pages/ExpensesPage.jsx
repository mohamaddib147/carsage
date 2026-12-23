// Expenses screen (CAR-64, `/expenses`, in the header's "Manage car" menu): a car's
// non-fuel costs (repair, maintenance, insurance, registration / inspection, parking,
// car wash, tolls, fines, other) and its monthly cost of ownership, fuel included.
//
// Expenses are read and written straight to `car_expenses` through Supabase: row-level
// security scopes every row to its owner and an expense can only go on the caller's own
// car; the table's CHECK constraints (fixed category list, positive capped amount,
// USD/LBP, sane date, note length) are the server-side validation. Expenses are never
// edited (there is no UPDATE); a mistake is deleted, after a confirmation, and re-added.
// The one rule the database can't check, a date in the future (Beirut), is checked here.
// "Scan a receipt" only fills the form's amount, currency and date for review.
// Nothing is created automatically from fill-ups. A cost typed on Maintenance's "Mark as done" is saved here too.
//
// The month summary and the chart combine this car's fill-up costs (fuel_logs) with
// its expenses, every amount converted through lib/currency.js's one rate (see
// lib/costs.js). Months come from the date text, "this month" from today's Beirut date.
// Every amount on screen goes through <Price>, so the header's USD | LBP switch changes
// them all. Loaded data is tagged with its car id, so cars never mix.

import { useEffect, useRef, useState } from "react";
import { useScrollToAlert } from "../lib/scrollToAlert.js";
import { Link } from "react-router-dom";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Text, Tooltip, XAxis, YAxis } from "recharts";
import PageShell from "../components/PageShell.jsx";
import Price from "../components/Price.jsx";
import { Droplets, Fuel, IdCard, Lock, MapPin, ReceiptText, Route, Settings2, Tag, TriangleAlert, Wrench } from "../components/iconsMore.jsx";
import { addPhoto, MAX_MAINTENANCE_PHOTOS } from "../lib/recordPhotos.js";
import PendingPhotos from "../components/PendingPhotos.jsx";
import ReceiptScanButton from "../components/ReceiptScanButton.jsx";
import RecordPhotos from "../components/RecordPhotos.jsx";
import { useAuth } from "../auth/useAuth.js";
import { useCurrency } from "../currency/useCurrency.js";
import { CURRENCIES, formatMoney } from "../lib/currency.js";
import { supabase } from "../lib/supabaseClient.js";
import { describeActionError, describeSaveError, LIMITS } from "../lib/limits.js";
import { formatFillDate } from "../lib/fuelLog.js";
import { todayInBeirut } from "../lib/maintenance.js";
import {
  categoryLabel,
  EXPENSE_CATEGORIES,
  formatAxisMoney,
  formatMonth,
  getExpenseErrors,
  hasChartData,
  monthlyChartPoints,
  monthlySummary,
  monthOf,
  monthsEndingWith,
  sortExpenses,
} from "../lib/costs.js";
import { useActiveCar } from "../theme/useActiveCar.js";
import { keepOrder, language, rich, t } from "../i18n/index.js";

const EXPENSE_COLUMNS = "id, spent_on, category, amount, currency, note, created_at";
const FUEL_COST_COLUMNS = "id, filled_at, cost_amount, cost_currency";

// One icon per expense category (CAR-83), from the shared set. Every category has its own, so the list
// scans by shape as well as by word; the word is always drawn too, so meaning never rests on the icon.
// Insurance is a lock (the set has no shield) and parking a map pin (no parking sign). No prototype (`__proto__: null`),
// so a stored key like "constructor" finds nothing instead of an inherited function (categoryLabel shows unknown keys as-is).
const CATEGORY_ICONS = {
  __proto__: null,
  repair: Wrench,
  maintenance: Settings2,
  insurance: Lock,
  registration: IdCard,
  parking: MapPin,
  car_wash: Droplets,
  tolls: Route,
  fines: TriangleAlert,
  other: Tag,
};

// The chart's two series are not categories, so each gets its own icon in the legend (CAR-83).
const LEGEND_ICONS = { [t("Fuel")]: Fuel, [t("Other costs")]: ReceiptText };

/**
 * A category's name with its icon beside it. The icon is decorative (aria-hidden), so the label stays
 * the accessible name. A key outside the fixed list (categoryLabel shows it as-is) gets the generic tag.
 * @param {{ categoryKey: string }} props
 * @returns {JSX.Element}
 */
function CategoryName({ categoryKey }) {
  const CategoryIcon = CATEGORY_ICONS[categoryKey] ?? Tag;
  return (
    <span className="category-name">
      <CategoryIcon size={16} />
      {categoryLabel(categoryKey)}
    </span>
  );
}

/**
 * Chart legend label (CAR-69). Recharts draws a legend's text in the series colour, and the
 * "Other costs" accent colour is far too light to read as text on most themes (1.2 to 3:1).
 * The coloured square beside the label still shows which series is which; the words use the
 * normal text colour. CAR-83: each series also has an icon beside its name.
 * @param {string} value the series name
 * @returns {JSX.Element}
 */
function legendLabel(value) {
  const SeriesIcon = LEGEND_ICONS[value];
  return (
    <span className="category-name" style={{ color: "var(--color-text)" }}>
      {SeriesIcon && <SeriesIcon size={16} />}
      {value}
    </span>
  );
}

/** "2005 Mercedes-Benz C230" — the car as the user knows it. */
function carLabel(car) {
  return keepOrder([car.year, car.make, car.model].filter(Boolean).join(" "));
}

/**
 * Loads one car's expenses and its fill-up costs.
 * @param {string} carId
 * @returns {Promise<{ carId: string, expenses: object[], fuelLogs: object[], error: string }>}
 */
async function fetchCarCosts(carId) {
  const [expensesReply, fuelReply] = await Promise.all([
    supabase.from("car_expenses").select(EXPENSE_COLUMNS).eq("car_id", carId).order("spent_on", { ascending: false }),
    supabase.from("fuel_logs").select(FUEL_COST_COLUMNS).eq("car_id", carId),
  ]);
  if (expensesReply.error) {
    return { carId, expenses: [], fuelLogs: [], error: describeActionError(expensesReply.error, t("Could not load your expenses. Please try again.")) };
  }
  return {
    carId,
    expenses: sortExpenses(expensesReply.data ?? []),
    // Fill-ups only add to the totals; if they fail, expenses still show.
    fuelLogs: fuelReply.error ? [] : (fuelReply.data ?? []),
    error: "",
  };
}

/**
 * One month under the chart in Arabic. The names are long ("كانون الأول 2026"), so each word goes on its own line and all
 * six months fit a phone. On the narrowest screens every second month is named, always including the current one.
 * @param {object} props - from Recharts: x, y, payload, index, width (of the axis) and visibleTicksCount
 */
function ArabicMonthTick({ x, y, payload, index, width, visibleTicksCount }) {
  if (width / visibleTicksCount < 32 && (visibleTicksCount - index) % 2 === 0) return null;
  return (
    <Text x={x} y={y} width={40} lineHeight="1.35em" textAnchor="middle" verticalAnchor="start" fontSize={11} fill="var(--color-text-muted)">
      {payload.value}
    </Text>
  );
}

/**
 * The chart's hover/tap detail: the month with its fuel and other costs.
 * @param {{ active?: boolean, payload?: { payload: { label: string, fuel: number | null, other: number | null } }[], currency: "USD" | "LBP" }} props
 * @returns {JSX.Element | null}
 */
function MonthTooltip({ active, payload, currency }) {
  if (!active || !payload?.length) return null;
  const point = payload[0].payload;
  return (
    <div className="fuel-log-chart__tooltip">
      <p className="fuel-log-chart__tooltip-date">{point.label}</p>
      <p>{rich("Fuel: {0}", point.fuel == null ? t("none logged") : formatMoney(point.fuel, currency))}</p>
      <p>{rich("Other costs: {0}", point.other == null ? t("none logged") : formatMoney(point.other, currency))}</p>
    </div>
  );
}

/**
 * Expenses screen: the user's cars (switchable), an add-an-expense form, this month's
 * cost of ownership with a category breakdown, a 6-month chart, and the expense history.
 * @returns {JSX.Element}
 */
function ExpensesPage() {
  const { user } = useAuth();
  const { setActiveCarId, selectInitialCar } = useActiveCar();
  const { currency: primaryCurrency } = useCurrency();
  const today = todayInBeirut();
  const thisMonth = monthOf(today);

  const [cars, setCars] = useState([]);
  const [loadingCars, setLoadingCars] = useState(true);
  const [selectedCarId, setSelectedCarId] = useState("");
  const [loaded, setLoaded] = useState({ carId: "", expenses: [], fuelLogs: [], error: "" });

  const [date, setDate] = useState(today);
  const [category, setCategory] = useState("");
  const [amount, setAmount] = useState("");
  // null = not chosen here, so the form follows the header's USD | LBP switch.
  const [chosenCurrency, setChosenCurrency] = useState(null);
  const currency = chosenCurrency ?? primaryCurrency;
  const [note, setNote] = useState("");
  const [pendingPhotos, setPendingPhotos] = useState([]);
  // What the last receipt scan filled in, shown under the scan button until the expense is saved.
  const [scanNote, setScanNote] = useState("");
  const [fieldErrors, setFieldErrors] = useState({});
  const [actionError, setActionError] = useState("");
  // QA fix: scrolls the first message into view when a tap on Add Expense stops with one (see lib/scrollToAlert.js).
  const scrollToAlert = useScrollToAlert();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  // PLAN-07: `busy` only disables the button after a re-render; this ref stops a second call in the same tick.
  const addingRef = useRef(false);
  const deletingRef = useRef(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);

  const selectedCar = cars.find((car) => car.id === selectedCarId) ?? null;
  const showingSelectedCar = loaded.carId === selectedCarId && selectedCarId !== "";
  const expenses = showingSelectedCar ? loaded.expenses : null;
  const fuelLogs = showingSelectedCar ? loaded.fuelLogs : [];
  const loadError = showingSelectedCar ? loaded.error : "";
  // Sums are kept in LBP and <Price> shows them in both currencies, so the switch
  // never needs a recalculation; the chart needs one numeric scale, the primary currency.
  const summary = expenses ? monthlySummary(fuelLogs, expenses, thisMonth, "LBP") : null;
  const chartPoints = expenses ? monthlyChartPoints(fuelLogs, expenses, monthsEndingWith(thisMonth), primaryCurrency) : [];

  useEffect(() => {
    if (!user) return undefined;
    let cancelled = false;

    async function loadCars() {
      setLoadingCars(true);
      const { data } = await supabase
        .from("cars")
        .select("id, make, model, year")
        .eq("user_id", user.id)
        .order("created_at", { ascending: true });
      if (cancelled) return;
      const list = data ?? [];
      setCars(list);
      // CAR-70: start on the active car (else the first) and report it, so the theme matches.
      setSelectedCarId(selectInitialCar(list));
      setLoadingCars(false);
    }

    loadCars();
    return () => {
      cancelled = true;
    };
  }, [user, selectInitialCar]);

  useEffect(() => {
    if (!selectedCarId) return undefined;
    let stale = false;
    fetchCarCosts(selectedCarId).then((next) => {
      if (!stale) setLoaded(next);
    });
    return () => {
      stale = true;
    };
  }, [selectedCarId]);

  /** Re-reads a car's costs after a write (unless the user has since switched cars). */
  async function reload(carId) {
    const next = await fetchCarCosts(carId);
    setLoaded((previous) => (previous.carId === next.carId ? next : previous));
  }

  /** CAR-55: the picked car also becomes the active one for brand theming. */
  function handleCarChange(carId) {
    setSelectedCarId(carId);
    setActiveCarId(carId, cars.find((car) => car.id === carId)?.make);
    setFieldErrors({});
    setActionError("");
    setNotice("");
    setConfirmDeleteId(null);
  }

  /**
   * Fills the form from a scanned receipt, for the user to check; a field that wasn't read keeps its value.
   * @param {{ amount: string | null, currency: "USD" | "LBP" | null, date: string | null }} fields
   */
  function fillFromReceipt({ amount: readAmount, currency: readCurrency, date: readDate }) {
    if (readAmount) setAmount(readAmount);
    if (readCurrency) setChosenCurrency(readCurrency);
    if (readDate) setDate(readDate);
    setFieldErrors({});
    setActionError("");
    const read = [readAmount && t("amount"), readDate && t("date")].filter(Boolean).join(t(" and "));
    const missing = [!readAmount && t("the amount"), readAmount && !readCurrency && t("the currency"), !readDate && t("the date")].filter(Boolean).join(t(" and "));
    setScanNote(t`Filled in the ${read} from your receipt. Check before you save${missing ? t`: ${missing} couldn't be read` : ""}.`);
  }

  /**
   * Validates the form, saves the expense, attaches any receipt photos and reloads the car's costs.
   * @param {import('react').FormEvent} event - the form's submit event.
   * @returns {Promise<void>}
   */
  async function handleAdd(event) {
    event.preventDefault();
    if (addingRef.current) return;
    addingRef.current = true;
    try {
      setActionError("");
      setNotice("");
      const errors = getExpenseErrors({ date, category, amount, note }, today);
      setFieldErrors(errors);
      if (Object.keys(errors).length > 0) {
        scrollToAlert(event.currentTarget);
        return;
      }

      const carId = selectedCarId;
      const trimmedNote = note.trim();
      setBusy(true);
      const { data, error } = await supabase.from("car_expenses").insert({
        user_id: user.id,
        car_id: carId,
        spent_on: date,
        category,
        amount: Number(amount),
        currency,
        note: trimmedNote === "" ? null : trimmedNote,
      }).select("id").single();
      if (error) {
        setActionError(describeSaveError(error));
        scrollToAlert();
        return;
      }
      // Receipts attach only AFTER the expense is saved; a photo that fails never undoes it.
      let failed = 0;
      for (const [index, file] of pendingPhotos.entries()) {
        try {
          await addPhoto("receipt", { userId: user.id, parentId: data.id, slot: index + 1, file });
        } catch {
          failed += 1;
        }
      }
      // The message only appears once the list and totals already include it.
      await reload(carId);
      setAmount("");
      setScanNote("");
      setNote("");
      setPendingPhotos([]);
      setCategory("");
      setDate(todayInBeirut());
      setNotice(
        failed === 0
          ? t`${categoryLabel(category)} expense added.`
          : t`Saved, but ${failed === 1 ? t("1 receipt couldn't be attached. You can add it from the list below.") : t`${failed} receipts couldn't be attached. You can add them from the list below.`}`,
      );
    } finally {
      addingRef.current = false;
      setBusy(false);
    }
  }

  /**
   * Deletes one expense the user has confirmed, then reloads the car's costs.
   * @param {{ id: string, category: string, spent_on: string }} expense - the expense to delete.
   * @returns {Promise<void>}
   */
  async function handleDelete(expense) {
    if (deletingRef.current) return;
    deletingRef.current = true;
    setActionError("");
    setNotice("");
    setBusy(true);
    try {
      const { error } = await supabase.from("car_expenses").delete().eq("id", expense.id);
      if (error) {
        setActionError(describeActionError(error, t("Could not delete this expense. Please try again.")));
        scrollToAlert();
        return;
      }
      await reload(selectedCarId);
      setConfirmDeleteId(null);
      setNotice(t`${categoryLabel(expense.category)} expense of ${formatFillDate(expense.spent_on)} deleted.`);
    } finally {
      deletingRef.current = false;
      setBusy(false);
    }
  }

  if (loadingCars) {
    return (
      <PageShell art="08-expenses">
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
      <PageShell art="08-expenses" description={t("Add a car before logging its costs.")}>
        <Link className="btn-primary" to="/cars/new">
          {t("Add Your Car")}
        </Link>
      </PageShell>
    );
  }

  const label = selectedCar ? carLabel(selectedCar) : "";
  const monthName = formatMonth(thisMonth);
  const SelectedCategoryIcon = CATEGORY_ICONS[category];
  const fieldError = (name) => (fieldErrors[name] ? <p role="alert" className="auth-form__error">{fieldErrors[name]}</p> : null);

  return (
    <PageShell art="08-expenses">
      <div className="route-params-card">
        <p className="form-section-label">{t("Add an expense")}</p>
        <form onSubmit={handleAdd} noValidate className="car-form">
          {cars.length > 1 ? (
            <div className="form-field">
              <label htmlFor="expenseCarId">{t("Car")}</label>
              <select id="expenseCarId" value={selectedCarId} onChange={(event) => handleCarChange(event.target.value)}>
                {cars.map((car) => (
                  <option key={car.id} value={car.id}>
                    {carLabel(car)}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <p className="fuel-log-car-name">{label}</p>
          )}

          <ReceiptScanButton id="expense-scan" onReceipt={fillFromReceipt} />
          {scanNote && <p role="status" className="form-hint">{scanNote}</p>}

          <div className="form-field">
            <label htmlFor="expenseDate">{t("Date *")}</label>
            <input
              id="expenseDate"
              type="date"
              max={today}
              min={LIMITS.MIN_FILL_DATE}
              value={date}
              aria-invalid={fieldErrors.date ? "true" : undefined}
              onChange={(event) => setDate(event.target.value)}
            />
            {fieldError("date")}
          </div>

          <div className="form-field">
            <label htmlFor="expenseCategory">{t("Category *")}</label>
            {/* A native <option> cannot hold an icon, so the chosen category's icon sits inside the select's left padding (CAR-83). */}
            <div className="category-select">
              {SelectedCategoryIcon && <SelectedCategoryIcon size={18} className="category-select__icon" />}
              <select
                id="expenseCategory"
                value={category}
                aria-invalid={fieldErrors.category ? "true" : undefined}
                onChange={(event) => setCategory(event.target.value)}
              >
                <option value="">{t("Choose a category")}</option>
                {EXPENSE_CATEGORIES.map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            {fieldError("category")}
          </div>

          <div className="form-field">
            <label htmlFor="expenseAmount">{t("Amount *")}</label>
            <div className="fuel-log-cost-row">
              <input
                id="expenseAmount"
                type="number"
                inputMode="decimal"
                step="any"
                min="0"
                placeholder={t("e.g. 25")}
                value={amount}
                aria-invalid={fieldErrors.amount ? "true" : undefined}
                onChange={(event) => setAmount(event.target.value)}
              />
              <select aria-label={t("Currency of the amount")} value={currency} onChange={(event) => setChosenCurrency(event.target.value)}>
                {CURRENCIES.map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </select>
            </div>
            {fieldError("amount")}
          </div>

          <div className="form-field">
            <label htmlFor="expenseNote">{t("Note")}</label>
            <input
              id="expenseNote"
              type="text"
              maxLength={LIMITS.EXPENSE_NOTE}
              placeholder={t("e.g. Hamra parking, 3 hours")}
              value={note}
              aria-invalid={fieldErrors.note ? "true" : undefined}
              onChange={(event) => setNote(event.target.value)}
            />
            {fieldError("note")}
          </div>

          <PendingPhotos
            kind="receipt"
            id="expense-photos"
            label={t("this expense")}
            files={pendingPhotos}
            max={MAX_MAINTENANCE_PHOTOS}
            disabled={busy}
            onChange={setPendingPhotos}
          />

          {actionError && <p role="alert" className="auth-form__error">{actionError}</p>}
          {notice && <p role="status" className="fuel-log-saved">{notice}</p>}

          <button className="btn-primary btn-block" type="submit" disabled={busy}>
            {busy ? t("Saving...") : t("Add Expense")}
          </button>
        </form>
      </div>

      <section className="dashboard-section" aria-label={t`Cost of ownership, ${monthName}`}>
        <h2>{monthName}{label ? t` for ${label}` : ""}</h2>
        {expenses === null ? (
          <p>{t("Loading costs...")}</p>
        ) : loadError ? (
          <p role="alert" className="auth-form__error">{loadError}</p>
        ) : summary.total == null ? (
          <p className="costs-empty">
            {rich("Nothing logged for {0} yet. Log fill-ups in the <1>Fuel Log</1> and other costs above to see what this car costs you each month.", monthName, <Link to="/fuel-log" />)}
          </p>
        ) : (
          <div className="costs-summary">
            <div className="costs-summary__total">
              <p className="costs-summary__label">{t("Total this month")}</p>
              <p className="costs-summary__value">
                <Price amount={summary.total} currency="LBP" />
              </p>
            </div>
            <dl className="costs-summary__split">
              <div>
                <dt>{t("Fuel")}</dt>
                <dd>{summary.fuel == null ? t("No fill-ups logged this month") : <Price amount={summary.fuel} currency="LBP" />}</dd>
              </div>
              <div>
                <dt>{t("Other costs")}</dt>
                <dd>{summary.other == null ? t("No other costs this month") : <Price amount={summary.other} currency="LBP" />}</dd>
              </div>
            </dl>
            {summary.byCategory.length > 0 && (
              <ul className="costs-breakdown" aria-label={t("Other costs by category")}>
                {summary.byCategory.map((row) => (
                  <li key={row.key}>
                    <CategoryName categoryKey={row.key} />
                    <Price amount={row.amount} currency="LBP" />
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {expenses && hasChartData(chartPoints) && (
        <section className="dashboard-section fuel-log-chart" aria-label={t("Monthly costs chart")}>
          <h2>{rich("Last {0} months", chartPoints.length)}</h2>
          <p className="fuel-log-chart__caption">
            {rich("Fuel and other costs per month, in {0}. A month with nothing logged is left empty.", primaryCurrency)}
          </p>
          <div className="fuel-log-chart__wrap">
            <ResponsiveContainer style={{ direction: "ltr" }} width="100%" height={240}>
              <BarChart data={chartPoints} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" />
                <XAxis
                  dataKey="label"
                  {...(language === "ar" && { interval: 0, height: 64 })}
                  tick={language === "ar" ? <ArabicMonthTick /> : { fontSize: 12, fill: "var(--color-text-muted)" }}
                />
                <YAxis width={language === "ar" && primaryCurrency === "USD" ? 64 : 76} tickFormatter={(value) => formatAxisMoney(value, primaryCurrency)} tick={{ fontSize: 12, fill: "var(--color-text-muted)" }} />
                <Tooltip content={(tooltipProps) => <MonthTooltip {...tooltipProps} currency={primaryCurrency} />} cursor={{ fill: "var(--color-border)", opacity: 0.4 }} />
                <Legend formatter={legendLabel} />
                <Bar dataKey="fuel" name={t("Fuel")} stackId="cost" fill="var(--color-primary)" />
                <Bar dataKey="other" name={t("Other costs")} stackId="cost" fill="var(--color-accent)" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>
      )}

      <section className="dashboard-section" aria-label={t("Expense history")}>
        <h2>{rich("Expenses{0}", label ? t` for ${label}` : "")}</h2>
        {expenses === null ? (
          <p>{t("Loading expenses...")}</p>
        ) : loadError ? null : expenses.length === 0 ? (
          <div className="fuel-log-empty">
            <p className="fuel-log-empty__title">{t("No expenses logged yet")}</p>
            <p>{t("Add a repair, parking, insurance or any other cost above. Fuel is counted from your Fuel Log.")}</p>
          </div>
        ) : (
          <div className="fuel-log-table-wrap">
            <table className="fuel-log-table">
              <caption className="sr-only">{rich("Expenses for {0}, newest first", label)}</caption>
              <thead>
                <tr>
                  <th scope="col">{t("Date")}</th>
                  <th scope="col">{t("Category")}</th>
                  <th scope="col">{t("Amount")}</th>
                  <th scope="col">{t("Note")}</th>
                  <th scope="col">{t("Receipts")}</th>
                  <th scope="col"><span className="sr-only">{t("Actions")}</span></th>
                </tr>
              </thead>
              <tbody>
                {expenses.map((expense) => (
                  <tr key={expense.id}>
                    <td>{formatFillDate(expense.spent_on)}</td>
                    <td><CategoryName categoryKey={expense.category} /></td>
                    <td>
                      <Price amount={Number(expense.amount)} currency={expense.currency} />
                    </td>
                    <td>{expense.note ? <bdi>{t(expense.note)}</bdi> : "-"}</td>
                    <td>
                      <RecordPhotos
                        kind="receipt"
                        parentId={expense.id}
                        userId={user.id}
                        label={t`the ${categoryLabel(expense.category)} expense of ${formatFillDate(expense.spent_on)}`}
                      />
                    </td>
                    <td>
                      {confirmDeleteId === expense.id ? (
                        <span role="alert" className="costs-confirm">
                          {rich("Delete this expense? <0>Delete</0> <1>Keep it</1>", <button
                            type="button"
                            className="maintenance-danger-btn"
                            disabled={busy}
                            onClick={(event) => {
                              if (event.detail > 1) return;
                              handleDelete(expense);
                            }} />, <button type="button" className="maintenance-link-btn" onClick={() => setConfirmDeleteId(null)} />)}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="maintenance-link-btn maintenance-link-btn--danger"
                          aria-label={t`Delete the ${categoryLabel(expense.category)} expense of ${formatFillDate(expense.spent_on)}`}
                          onClick={() => setConfirmDeleteId(expense.id)}
                        >
                          {t("Delete")}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </PageShell>
  );
}

export default ExpensesPage;
