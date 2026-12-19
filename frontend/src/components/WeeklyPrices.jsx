import { useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useCurrency } from "../currency/useCurrency.js";
import { convertAmount } from "../lib/currency.js";
import { formatFillDate, formatLiters } from "../lib/fuelLog.js";
import { ChevronDown } from "./icons.jsx";
import Price from "./Price.jsx";
import "./weeklyPrices.css";

const GRADES = { "95_octane": "Gasoline 95", "98_octane": "Gasoline 98", diesel: "Diesel" };
const PERIODS = [[1, "1M"], [3, "3M"], [6, "6M"], [12, "1Y"]];
const UNIT = 20;
const DAY = 86400000;
const dayInBeirut = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Beirut" });
const shortDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

function startDate(today, months) {
  const date = new Date(today);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() - months, 1);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
  date.setUTCDate(Math.min(day, last.getUTCDate()));
  return date.getTime();
}

// Use only the quote available on or before the fill date. Stop at the next
// scheduled price day rather than carrying a missed update into a comparison.
function referenceOn(history, date) {
  const point = history.findLast(row => row.date <= date);
  if (!point) return null;
  const days = (Date.parse(date) - Date.parse(point.date)) / DAY;
  if (days > 3) return null;
  for (let i = 1; i <= days; i++) {
    const weekday = new Date(Date.parse(point.date) + i * DAY).getUTCDay();
    if (weekday === 2 || weekday === 5) return null;
  }
  return point;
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
        {selected && <span className="pump-tag">Car default</span>}
      </div>
      {price ? (
        <>
          <Price amount={price * UNIT} currency="LBP" />
          <div className="pump-row pump-meta">
            {change === null ? <span>Awaiting comparison</span> : (
              <span className={change < 0 ? "pump-down" : change > 0 ? "pump-up" : ""}>
                {change > 0 ? "+" : ""}{change.toFixed(1)}% vs {shortDate.format(Date.parse(prior.date))}
              </span>
            )}
            {info?.stale && <strong className="pump-up">Outdated</strong>}
          </div>
          {info && <span className="pump-meta">{info.source} · Saved {formatFillDate(dayInBeirut.format(new Date(info.updated_at)))}</span>}
        </>
      ) : <span className="pump-meta">Price unavailable</span>}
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
      <summary>Price history <ChevronDown size={18} /></summary>
      {open && (
        <>
          <div className="pump-row pump-controls">
            <select aria-label="Fuel grade for price history" value={series} onChange={event => setSeries(event.target.value)}>
              {Object.entries(GRADES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
            <div role="group" aria-label="Price history period">
              {PERIODS.map(([period, label]) => (
                <button type="button" key={period} aria-pressed={months === period}
                  aria-label={period === 12 ? "1 year" : period === 1 ? "1 month" : period + " months"}
                  onClick={() => setMonths(period)}>{label}</button>
              ))}
            </div>
          </div>
          {points.length < 2 ? (
            <p className="pump-meta">{!history ? "History is unavailable right now." :
              points.length ? "One price recorded. The chart needs a second update." : "No recorded prices in this period."}</p>
          ) : (
            <>
              <div className="pump-plot" aria-label={GRADES[series] + " prices per 20 liters in " + currency}>
                <ResponsiveContainer width="100%" height={194}>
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
              <p className="pump-meta">{points.length} saved prices · {currency} per 20 L · {formatFillDate(points[0].date)} to {formatFillDate(points.at(-1).date)}</p>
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
  const quote = last && referenceOn(data.history?.[grade] ?? [], last.filled_at);
  const difference = quote ? convertAmount(Number(last.cost_amount), last.cost_currency, "LBP") -
    quote.lbp_per_liter * Number(last.liters) : null;
  return (
    <div className="pump-insights">
      <div>
        <span>This month’s fuel spend</span>
        {spent == null ? <small>No total available</small> : <Price amount={spent} currency="LBP" />}
        <small>{new Date(currentMonth + "-01").toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" })}</small>
      </div>
      <div>
        <span>Full tank estimate</span>
        {tank > 0 && rate ? (
          <>
            <Price amount={tank * rate} currency="LBP" />
            <small>{formatLiters(tank)} L · {GRADES[grade]}{stale && " · Outdated price"}</small>
            {saving > 0 && <small className="pump-down">Save <Price amount={saving} currency="LBP" /> per tank vs {shortDate.format(Date.parse(prior.date))}</small>}
          </>
        ) : <small>{tank > 0 ? "Waiting for a price" : "Add tank capacity in Car Profile"}</small>}
      </div>
      <div>
        <span>Last fill vs published price</span>
        {quote ? (
          <>
            {Math.abs(difference) < 0.5 ? <strong>Matched price</strong> : (
              <strong><Price amount={Math.abs(difference)} currency="LBP" /> {difference > 0 ? "above" : "below"}</strong>
            )}
            <small>{formatFillDate(last.filled_at)} · {formatLiters(last.liters)} L</small>
            <small>{GRADES[grade]} · {quote.source} · {formatFillDate(quote.date)}</small>
          </>
        ) : <small>{!entries ? "No comparison available" : last ? "No matching price for that date" : "Log a fill-up to compare"}</small>}
      </div>
    </div>
  );
}

export default function WeeklyPrices({ data, car, grade, entries, currentMonth }) {
  const available = Object.keys(GRADES).some(key => data?.prices?.[key]?.lbp_per_liter);
  return (
    <section className="pump" aria-label="Weekly fuel prices">
      <div className="pump-row pump-heading">
        <h2>Weekly fuel prices</h2>
        <span>Lebanon · Per 20 L · Tue &amp; Fri</span>
      </div>
      {available ? (
        <>
          <div className="pump-grid">
            {Object.keys(GRADES).map(key => <Quote key={key} data={data} grade={key} selected={key === grade} />)}
          </div>
          <PriceHistory history={data.history} grade={grade} />
          {car && grade && <Insights data={data} car={car} grade={grade} entries={entries} currentMonth={currentMonth} />}
        </>
      ) : <p className="pump-meta">{data === undefined ? "Loading prices…" : "Fuel prices are unavailable. You can still log fill-ups."}</p>}
    </section>
  );
}
