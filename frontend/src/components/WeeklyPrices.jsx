import { useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useCurrency } from "../currency/useCurrency.js";
import { convertAmount } from "../lib/currency.js";
import { formatFillDate, formatLiters, publishedPriceOn } from "../lib/fuelLog.js";
import { ChevronDown } from "./icons.jsx";
import Price from "./Price.jsx";
import "./weeklyPrices.css";
import { dateLocale, rich, t } from "../i18n/index.js";

const GRADES = { "95_octane": t("Gasoline 95"), "98_octane": t("Gasoline 98"), diesel: t("Diesel") };
const PERIODS = [[1, t("1M")], [3, t("3M")], [6, t("6M")], [12, t("1Y")]];
const UNIT = 20;
const DAY = 86400000;
const dayInBeirut = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Beirut" });
const shortDate = new Intl.DateTimeFormat(dateLocale("en-GB"), { day: "numeric", month: "short", timeZone: "UTC" });

function startDate(today, months) {
  const date = new Date(today);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() - months, 1);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
  date.setUTCDate(Math.min(day, last.getUTCDate()));
  return date.getTime();
}

function previousQuote(data, grade) {
  const info = data.details?.[grade];
  if (!info?.updated_at) return null;
  const date = dayInBeirut.format(new Date(info.updated_at));
  const prior = data.history?.[grade]?.findLast(row => row.date < date);
  return prior && Date.parse(date) - Date.parse(prior.date) <= 7 * DAY ? prior : null;
}

function Quote({ data, grade, selected }) {
  const info = data.details?.[grade];
  const price = data.prices[grade]?.lbp_per_liter;
  const prior = previousQuote(data, grade);
  const change = price && prior ? 100 * (price / prior.lbp_per_liter - 1) : null;
  return (
    <div className="pump-quote" data-selected={selected}>
      <div className="pump-row">
        <strong>{GRADES[grade]}</strong>
        {selected && <span className="pump-tag">{t("Car default")}</span>}
      </div>
      {price ? (
        <>
          <Price amount={price * UNIT} currency="LBP" />
          <div className="pump-row pump-meta">
            {change === null ? <span>{t("Awaiting comparison")}</span> : (
              <span className={change < 0 ? "pump-down" : change > 0 ? "pump-up" : ""}>{rich("{0}{1}% vs {2}", change > 0 ? "+" : "", change.toFixed(1), shortDate.format(Date.parse(prior.date)))}
              </span>
            )}
            {info?.stale && <strong className="pump-up">{t("Outdated")}</strong>}
          </div>
          {info && <span className="pump-meta">{rich("{0} · Saved {1}", info.source, formatFillDate(dayInBeirut.format(new Date(info.updated_at))))}</span>}
        </>
      ) : <span className="pump-meta">{t("Price unavailable")}</span>}
    </div>
  );
}

function PriceHistory({ history, grade }) {
  const { currency } = useCurrency();
  const [months, setMonths] = useState(1);
  const [series, setSeries] = useState(grade ?? "95_octane");
  const [open, setOpen] = useState(() => window.matchMedia?.("(min-width: 720px)").matches ?? false);
  const from = startDate(dayInBeirut.format(new Date()), months);
  const points = (history?.[series] ?? []).filter(row => Date.parse(row.date) >= from).map(row => ({
    ...row, time: Date.parse(row.date), value: convertAmount(row.lbp_per_liter * UNIT, "LBP", currency),
  }));
  return (
    <details className="pump-history" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{t("Price history")} <ChevronDown size={18} /></summary>
      {open && (
        <>
          <div className="pump-row pump-controls">
            <select aria-label={t("Fuel grade for price history")} value={series} onChange={event => setSeries(event.target.value)}>
              {Object.entries(GRADES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
            <div role="group" aria-label={t("Price history period")}>
              {PERIODS.map(([period, label]) => (
                <button type="button" key={period} aria-pressed={months === period}
                  aria-label={`${label}, ${period === 12 ? t("1 year") : period === 1 ? t("1 month") : period + t(" months")}`}
                  onClick={() => setMonths(period)}>{label}</button>
              ))}
            </div>
          </div>
          {points.length < 2 ? (
            <p className="pump-meta">{!history ? t("History is unavailable right now.") :
              points.length ? t("One price recorded. The chart needs a second update.") : t("No recorded prices in this period.")}</p>
          ) : (
            <>
              <div className="pump-plot" role="group" aria-label={GRADES[series] + t(" prices per 20 liters in ") + currency}>
                <ResponsiveContainer style={{ direction: "ltr" }} width="100%" height={194}>
                  <LineChart data={points} margin={{ top: 12, right: 20, bottom: 0, left: 0 }}>
                    <CartesianGrid vertical={false} stroke="var(--color-border)" strokeDasharray="4 4" />
                    <XAxis dataKey="time" type="number" scale="time" domain={["dataMin", "dataMax"]}
                      tickFormatter={time => shortDate.format(time)} minTickGap={32} tickLine={false} fontSize={11} />
                    <YAxis domain={["auto", "auto"]} width={58} tickLine={false} axisLine={false} fontSize={11}
                      tickFormatter={value => currency === "LBP" ? (value / 1000000).toFixed(3) + "M" : value.toFixed(2)} />
                    <Tooltip content={({ active, payload }) => {
                      const row = payload?.[0]?.payload;
                      return active && row ? (
                        <div className="fuel-log-chart__tooltip">
                          <p>{formatFillDate(row.date)} · {row.source}</p>
                          <Price amount={row.lbp_per_liter * UNIT} currency="LBP" />
                        </div>
                      ) : null;
                    }} />
                    <Line dataKey="value" type="linear" stroke="var(--brand-primary)" strokeWidth={2.5}
                      dot={{ r: points.length > 30 ? 1 : 3, fill: "var(--brand-primary)" }}
                      activeDot={{ r: 5 }} isAnimationActive={false} />
                  </LineChart>
                </ResponsiveContainer>
              </div>
              <p className="pump-meta">{rich("{0} saved prices · {1} per 20 L · {2} to {3}", points.length, currency, formatFillDate(points[0].date), formatFillDate(points.at(-1).date))}</p>
            </>
          )}
        </>
      )}
    </details>
  );
}

function Insights({ data, grade, entries, car, currentMonth }) {
  const tank = Number(car?.fuel_tank_capacity_liters);
  const rate = data.prices[grade]?.lbp_per_liter;
  const prior = previousQuote(data, grade);
  const stale = data.details?.[grade]?.stale;
  const saving = !stale && rate && prior && prior.lbp_per_liter > rate ? (prior.lbp_per_liter - rate) * tank : 0;
  const spent = entries?.filter(row => row.filled_at.startsWith(currentMonth))
    .reduce((sum, row) => sum + convertAmount(Number(row.cost_amount), row.cost_currency, "LBP"), 0);
  const last = entries?.[0];
  const quote = last && publishedPriceOn(data.history?.[grade] ?? [], last.filled_at);
  const difference = quote ? convertAmount(Number(last.cost_amount), last.cost_currency, "LBP") -
    quote.lbp_per_liter * Number(last.liters) : null;
  return (
    <div className="pump-insights">
      <div>
        <span>{t("This month’s fuel spend")}</span>
        {spent == null ? <small>{t("No total available")}</small> : <Price amount={spent} currency="LBP" />}
        <small>{new Date(currentMonth + "-01").toLocaleDateString(dateLocale("en-GB"), { month: "long", year: "numeric", timeZone: "UTC" })}</small>
      </div>
      <div>
        <span>{t("Full tank estimate")}</span>
        {tank > 0 && rate ? (
          <>
            <Price amount={tank * rate} currency="LBP" />
            <small>{t`${formatLiters(tank)} L`} · {GRADES[grade]}{stale && t(" · Outdated price")}</small>
            {saving > 0 && <small className="pump-down">{rich("Save {0} per tank vs {1}", <Price amount={saving} currency="LBP" />, shortDate.format(Date.parse(prior.date)))}</small>}
          </>
        ) : <small>{tank > 0 ? t("Waiting for a price") : t("Add tank capacity in Car Profile")}</small>}
      </div>
      <div>
        <span>{t("Last fill vs published price")}</span>
        {quote ? (
          <>
            {Math.abs(difference) < 0.5 ? <strong>{t("Matched price")}</strong> : (
              <strong><Price amount={Math.abs(difference)} currency="LBP" /> {difference > 0 ? t("above") : t("below")}</strong>
            )}
            <small>{formatFillDate(last.filled_at)} · {t`${formatLiters(last.liters)} L`}</small>
            <small>{GRADES[grade]} · {quote.source} · {formatFillDate(quote.date)}</small>
          </>
        ) : <small>{!entries ? t("No comparison available") : last ? t("No matching price for that date") : t("Log a fill-up to compare")}</small>}
      </div>
    </div>
  );
}

export default function WeeklyPrices({ data, car, grade, entries, currentMonth }) {
  const available = Object.keys(GRADES).some(key => data?.prices?.[key]?.lbp_per_liter);
  return (
    <section className="pump" aria-label={t("Weekly fuel prices")}>
      <div className="pump-row pump-heading">
        <h2>{t("Weekly fuel prices")}</h2>
        <span>{t("Lebanon · Per 20 L · Tue & Fri")}</span>
      </div>
      {available ? (
        <>
          <div className="pump-grid">
            {Object.keys(GRADES).map(key => <Quote key={key} data={data} grade={key} selected={key === grade} />)}
          </div>
          <PriceHistory history={data.history} grade={grade} />
          {car && grade && <Insights data={data} car={car} grade={grade} entries={entries} currentMonth={currentMonth} />}
        </>
      ) : <p className="pump-meta">{data === undefined ? t("Loading prices…") : t("Fuel prices are unavailable. You can still log fill-ups.")}</p>}
    </section>
  );
}
