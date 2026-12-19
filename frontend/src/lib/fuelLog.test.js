// Tests for the Fuel Log helpers (CAR-53): the add-a-fill-up validation (required
// and positive, at its boundaries), today's date without a time-zone slip, price
// per liter, newest-first sorting, and how dates, liters and money are shown.

import { describe, expect, it } from "vitest";
import {
  fillUpChartPoints,
  findDuplicateFillUp,
  priceBucketForFuelType,
  publishedPriceOn,
  suggestFillUp,
  formatFillDate,
  CANISTER_LITERS,
  formatLiters,
  getFillUpErrors,
  monthlyFuelEstimate,
  pricePer20Liters,
  pricePerLiter,
  sortFillUps,
  todayLocal,
} from "./fuelLog.js";
import { LIMITS } from "./limits.js";
import { LBP_PER_USD } from "./currency.js";

const TODAY = "2026-09-21";
const VALID = { date: "2026-09-20", liters: "19.6", cost: "30" };

describe("todayLocal", () => {
  it("is the local calendar date, zero-padded", () => {
    expect(todayLocal(new Date(2026, 0, 5, 12, 0))).toBe("2026-01-05");
    expect(todayLocal(new Date(2026, 11, 31, 23, 59))).toBe("2026-12-31");
  });

  it("does not slip to another day late in the evening (a UTC conversion would)", () => {
    expect(todayLocal(new Date(2026, 8, 21, 23, 30))).toBe("2026-09-21");
    expect(todayLocal(new Date(2026, 8, 21, 0, 30))).toBe("2026-09-21");
  });
});

describe("getFillUpErrors — the normal case", () => {
  it("accepts a valid fill-up", () => {
    expect(getFillUpErrors(VALID, TODAY)).toEqual({});
  });

  it("accepts today's date and decimal values", () => {
    expect(getFillUpErrors({ date: TODAY, liters: "0.01", cost: "0.5" }, TODAY)).toEqual({});
  });
});

describe("getFillUpErrors — all three fields are required", () => {
  it("flags every empty field", () => {
    const errors = getFillUpErrors({ date: "", liters: "", cost: "" }, TODAY);

    expect(errors.date).toMatch(/choose the date/i);
    expect(errors.liters).toMatch(/required/i);
    expect(errors.cost).toMatch(/required/i);
  });

  it.each(["", "   "])("treats %j (blank or spaces) as missing", (blank) => {
    const errors = getFillUpErrors({ ...VALID, liters: blank, cost: blank }, TODAY);

    expect(errors.liters).toMatch(/required/i);
    expect(errors.cost).toMatch(/required/i);
  });

  it("copes with values that are missing altogether", () => {
    const errors = getFillUpErrors({}, TODAY);

    expect(Object.keys(errors).sort()).toEqual(["cost", "date", "liters"]);
  });
});

describe("getFillUpErrors — liters and cost must be positive numbers", () => {
  it.each(["0", "-1", "-0.01", "abc", "1e", "NaN", "Infinity", "-Infinity"])("rejects liters %j", (liters) => {
    expect(getFillUpErrors({ ...VALID, liters }, TODAY).liters).toMatch(/greater than 0/i);
  });

  it.each(["0", "-1", "-0.01", "abc", "NaN", "Infinity"])("rejects cost %j", (cost) => {
    expect(getFillUpErrors({ ...VALID, cost }, TODAY).cost).toMatch(/greater than 0/i);
  });

  it("accepts the smallest and the largest allowed liters, rejects just over", () => {
    expect(getFillUpErrors({ ...VALID, liters: "0.01" }, TODAY).liters).toBeUndefined();
    expect(getFillUpErrors({ ...VALID, liters: String(LIMITS.MAX_FILL_LITERS) }, TODAY).liters).toBeUndefined();
    expect(getFillUpErrors({ ...VALID, liters: String(LIMITS.MAX_FILL_LITERS + 0.01) }, TODAY).liters).toMatch(
      /200 or less/,
    );
  });

  it("accepts the largest allowed cost, rejects just over", () => {
    expect(getFillUpErrors({ ...VALID, cost: String(LIMITS.MAX_FILL_COST) }, TODAY).cost).toBeUndefined();
    expect(getFillUpErrors({ ...VALID, cost: String(LIMITS.MAX_FILL_COST * 10) }, TODAY).cost).toMatch(/too large/i);
  });
});

describe("getFillUpErrors — the date", () => {
  it("rejects a future date and accepts today", () => {
    expect(getFillUpErrors({ ...VALID, date: "2026-09-22" }, TODAY).date).toMatch(/future/i);
    expect(getFillUpErrors({ ...VALID, date: TODAY }, TODAY).date).toBeUndefined();
  });

  it.each(["2026-02-30", "2026-13-01", "2026-00-10", "21/09/2026", "yesterday", "2026-9-1"])(
    "rejects the impossible or oddly written date %j",
    (date) => {
      expect(getFillUpErrors({ ...VALID, date }, TODAY).date).toMatch(/valid date/i);
    },
  );

  it("accepts 29 February in a leap year only", () => {
    expect(getFillUpErrors({ ...VALID, date: "2024-02-29" }, TODAY).date).toBeUndefined();
    expect(getFillUpErrors({ ...VALID, date: "2025-02-29" }, TODAY).date).toMatch(/valid date/i);
  });

  it("rejects a date before the database's floor and accepts the floor itself", () => {
    expect(getFillUpErrors({ ...VALID, date: "1999-12-31" }, TODAY).date).toMatch(/too far in the past/i);
    expect(getFillUpErrors({ ...VALID, date: LIMITS.MIN_FILL_DATE }, TODAY).date).toBeUndefined();
  });
});

describe("pricePerLiter", () => {
  it("divides the cost by the liters", () => {
    expect(pricePerLiter({ liters: 20, cost_amount: 30 })).toBe(1.5);
  });

  it("accepts numbers that arrive as strings (Postgres numeric)", () => {
    expect(pricePerLiter({ liters: "19.6", cost_amount: "30" })).toBeCloseTo(1.5306, 4);
  });

  it.each([{ liters: 0, cost_amount: 10 }, { liters: -5, cost_amount: 10 }, { liters: "x", cost_amount: 10 }, { liters: 5, cost_amount: "x" }])(
    "returns null instead of Infinity or NaN for %j",
    (entry) => {
      expect(pricePerLiter(entry)).toBeNull();
    },
  );
});

describe("pricePer20Liters", () => {
  it("uses the 20-liter canister Lebanese fuel prices are quoted in", () => {
    expect(CANISTER_LITERS).toBe(20);
  });

  it("is the price per liter times 20", () => {
    expect(pricePer20Liters({ liters: 20, cost_amount: 30 })).toBe(30);
    expect(pricePer20Liters({ liters: 40, cost_amount: 60 })).toBe(30);
    expect(pricePer20Liters({ liters: 10, cost_amount: 12 })).toBeCloseTo(24, 10);
  });

  it("is exact: derived from the unrounded price per liter, not from a rounded copy (19.6 L for $30 -> 30.61, not 30.60)", () => {
    const entry = { liters: 19.6, cost_amount: 30 };

    expect(pricePer20Liters(entry)).toBeCloseTo((30 / 19.6) * 20, 10);
    expect(pricePer20Liters(entry)).toBeCloseTo(30.612245, 5);
    expect(pricePer20Liters(entry)).not.toBeCloseTo(1.53 * 20, 2);
    expect(pricePer20Liters(entry)).toBeCloseTo(pricePerLiter(entry) * 20, 10);
  });

  it("accepts numbers that arrive as strings (Postgres numeric)", () => {
    expect(pricePer20Liters({ liters: "19.6", cost_amount: "30" })).toBeCloseTo(30.612245, 5);
  });

  it.each([{ liters: 0, cost_amount: 10 }, { liters: -5, cost_amount: 10 }, { liters: "x", cost_amount: 10 }, { liters: 5, cost_amount: "x" }])(
    "returns null (never Infinity or NaN) when the price per liter can't be worked out: %j",
    (entry) => {
      expect(pricePer20Liters(entry)).toBeNull();
    },
  );
});

describe("sortFillUps", () => {
  it("puts the newest date first", () => {
    const sorted = sortFillUps([
      { id: "a", filled_at: "2026-09-01" },
      { id: "c", filled_at: "2026-09-21" },
      { id: "b", filled_at: "2026-09-10" },
    ]);

    expect(sorted.map((entry) => entry.id)).toEqual(["c", "b", "a"]);
  });

  it("puts the later-logged entry first when two share a date", () => {
    const sorted = sortFillUps([
      { id: "first", filled_at: "2026-09-21", created_at: "2026-09-21T08:00:00Z" },
      { id: "second", filled_at: "2026-09-21", created_at: "2026-09-21T18:00:00Z" },
    ]);

    expect(sorted.map((entry) => entry.id)).toEqual(["second", "first"]);
  });

  it("does not change the array it was given, and handles an empty list", () => {
    const original = [
      { id: "a", filled_at: "2026-09-01" },
      { id: "b", filled_at: "2026-09-02" },
    ];

    sortFillUps(original);

    expect(original.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(sortFillUps([])).toEqual([]);
  });
});

describe("fillUpChartPoints (Fuel Log bar chart)", () => {
  const A = { filled_at: "2026-09-01", liters: 30, cost_amount: 45, cost_currency: "USD", created_at: "2026-09-01T09:00:00Z" };
  const B = { filled_at: "2026-09-21", liters: 19.6, cost_amount: 30, cost_currency: "USD", created_at: "2026-09-21T09:00:00Z" };
  const LBP_ENTRY = { filled_at: "2026-09-15", liters: 25, cost_amount: 2_500_000, cost_currency: "LBP", created_at: "2026-09-15T09:00:00Z" };

  it("orders points oldest first, the opposite of the table's newest-first order", () => {
    const points = fillUpChartPoints([B, A], "USD");

    expect(points.map((point) => point.date)).toEqual(["2026-09-01", "2026-09-21"]);
  });

  it("is each entry's liters, unconverted (liters need no currency)", () => {
    const points = fillUpChartPoints([A, B], "USD");

    expect(points.map((point) => point.liters)).toEqual([30, 19.6]);
  });

  it("is each entry's cost, in the requested currency", () => {
    const points = fillUpChartPoints([A], "USD");

    expect(points[0].cost).toBe(45); // already USD
  });

  it("converts every point's cost to the same currency, so USD and LBP entries compare on one tooltip scale", () => {
    const points = fillUpChartPoints([A, LBP_ENTRY], "USD");

    expect(points[0].cost).toBeCloseTo(45, 10); // already USD
    expect(points[1].cost).toBeCloseTo(2_500_000 / LBP_PER_USD, 10); // LBP entry converted to USD
    expect(points[1].liters).toBe(25); // liters themselves are untouched by the conversion
  });

  it("converts cost to LBP just as well", () => {
    const points = fillUpChartPoints([A], "LBP");

    expect(points[0].cost).toBeCloseTo(45 * LBP_PER_USD, 6);
  });

  it("still plots a fill-up with an unpriceable entry (e.g. zero liters) — liters is the primary value, not price", () => {
    const points = fillUpChartPoints([A, { ...B, liters: 0 }], "USD");

    expect(points).toHaveLength(2);
    expect(points[1]).toMatchObject({ date: "2026-09-21", liters: 0 });
  });

  it("skips an entry whose liters figure isn't a usable number, instead of a broken bar", () => {
    const points = fillUpChartPoints([A, { ...B, liters: "not a number" }], "USD");

    expect(points).toHaveLength(1);
    expect(points[0].date).toBe("2026-09-01");
  });

  it("does not mutate the entries array it was given", () => {
    const entries = [B, A];

    fillUpChartPoints(entries, "USD");

    expect(entries).toEqual([B, A]);
  });

  it("returns an empty list for no entries", () => {
    expect(fillUpChartPoints([], "USD")).toEqual([]);
  });
});

describe("formatting", () => {
  it("shows liters with up to two decimals and no trailing zeros", () => {
    expect(formatLiters(19.6)).toBe("19.6");
    expect(formatLiters("30.00")).toBe("30");
    expect(formatLiters(12.345)).toBe("12.35");
  });

  it("shows a date as day, short month, year — with no time-zone shift", () => {
    expect(formatFillDate("2026-09-21")).toBe("21 Sep 2026");
    expect(formatFillDate("2026-01-01")).toBe("1 Jan 2026");
    expect(formatFillDate("2026-12-31")).toBe("31 Dec 2026");
  });

  it("returns something that is not a date unchanged rather than crashing", () => {
    expect(formatFillDate("not a date")).toBe("not a date");
  });
});

describe("findDuplicateFillUp", () => {
  const logged = [{ id: "a", filled_at: "2026-09-21", liters: "30", cost_amount: "45", cost_currency: "USD" }];
  const values = { date: "2026-09-21", liters: "30.00", cost: "45", currency: "USD" };

  it("finds a fill-up with the same date, liters, cost and currency (numbers compared, not text)", () => {
    expect(findDuplicateFillUp(values, logged)?.id).toBe("a");
  });

  it.each([
    ["date", { date: "2026-09-20" }],
    ["liters", { liters: "30.5" }],
    ["cost", { cost: "46" }],
    ["currency", { currency: "LBP" }],
  ])("ignores one that differs in %s", (_field, change) => {
    expect(findDuplicateFillUp({ ...values, ...change }, logged)).toBeUndefined();
  });

  it("handles a log that has not loaded yet", () => {
    expect(findDuplicateFillUp(values, null)).toBeUndefined();
  });
});

describe("priceBucketForFuelType", () => {
  it.each([
    ["Gasoline", null, "95_octane"],
    ["Gasoline", "98_octane", "98_octane"],
    ["Hybrid", "98_octane", "98_octane"],
    ["Diesel", "98_octane", "diesel"],
    ["Electric", "98_octane", null],
    ["", undefined, "95_octane"],
  ])("%s with preference %s uses %s", (fuelType, preferred, expected) => {
    expect(priceBucketForFuelType(fuelType, preferred)).toBe(expected);
  });
});

describe("publishedPriceOn", () => {
  // 2026-09-15 is a Tuesday and 2026-09-18 a Friday: the two weekly update days.
  const history = [
    { date: "2026-09-15", lbp_per_liter: 150_000 },
    { date: "2026-09-18", lbp_per_liter: 145_000 },
  ];

  it("uses the latest quote on or before the date", () => {
    expect(publishedPriceOn(history, "2026-09-17")?.lbp_per_liter).toBe(150_000);
    expect(publishedPriceOn(history, "2026-09-18")?.lbp_per_liter).toBe(145_000);
  });

  it("never carries a quote past the next scheduled update (a missed Tuesday)", () => {
    expect(publishedPriceOn(history, "2026-09-22")).toBeNull();
  });

  it("returns null before the first quote and for no history", () => {
    expect(publishedPriceOn(history, "2026-09-01")).toBeNull();
    expect(publishedPriceOn([], "2026-09-18")).toBeNull();
  });
});

describe("suggestFillUp", () => {
  it("works out the cost from liters, in the form's currency (whole pounds, cents for dollars)", () => {
    expect(suggestFillUp({ liters: "20", cost: "", currency: "LBP" }, 150_000)).toEqual({ field: "cost", value: "3000000" });
    expect(suggestFillUp({ liters: "20", cost: "", currency: "USD" }, LBP_PER_USD)).toEqual({ field: "cost", value: "20.00" });
  });

  it("works out liters from the cost, to 2 decimals", () => {
    expect(suggestFillUp({ liters: "", cost: "1000000", currency: "LBP" }, 150_000)).toEqual({ field: "liters", value: "6.67" });
  });

  it.each([
    ["both are typed", { liters: "20", cost: "30" }, 150_000],
    ["neither is typed", { liters: "", cost: "" }, 150_000],
    ["the typed value is not positive", { liters: "0", cost: "" }, 150_000],
    ["there is no price", { liters: "20", cost: "" }, null],
  ])("suggests nothing when %s", (_case, values, price) => {
    expect(suggestFillUp({ currency: "USD", ...values }, price)).toBeNull();
  });
});

describe("monthlyFuelEstimate", () => {
  const fill = (filled_at, cost_amount, cost_currency = "USD") => ({ filled_at, liters: "30", cost_amount, cost_currency });

  it("counts the fuel bought after the oldest fill-up over the days to the newest, scaled to 30 days", () => {
    const entries = [fill("2026-09-01", "30"), fill("2026-09-15", "30"), fill("2026-09-30", "30")];
    // $60 bought over the 29 days from 1 Sep to 30 Sep.
    const estimate = monthlyFuelEstimate(entries, "2026-10-01", "USD");
    expect(estimate.amount).toBeCloseTo((60 / 29) * 30);
    expect(estimate).toMatchObject({ fillUps: 3, days: 29 });
  });

  it("does not jump when a fill-up is saved: a steady $30 every 14 days stays the same", () => {
    const steady = [fill("2026-08-04", "30"), fill("2026-08-18", "30"), fill("2026-09-01", "30"), fill("2026-09-15", "30")];
    const before = monthlyFuelEstimate(steady, "2026-09-28", "USD").amount;
    const after = monthlyFuelEstimate([...steady, fill("2026-09-29", "30")], "2026-09-29", "USD").amount;
    expect(before).toBeCloseTo((30 / 14) * 30);
    expect(after).toBeCloseTo(before);
  });

  it("converts each fill-up into the result's currency", () => {
    const entries = [fill("2026-09-01", "30"), fill("2026-09-15", String(30 * LBP_PER_USD), "LBP"), fill("2026-09-30", "30")];
    expect(monthlyFuelEstimate(entries, "2026-10-01", "USD").amount).toBeCloseTo((60 / 29) * 30);
  });

  it("leaves out fill-ups older than 90 days and ones dated after today", () => {
    const entries = [fill("2026-01-01", "999"), fill("2026-09-01", "30"), fill("2026-09-15", "30"), fill("2026-09-30", "30"), fill("2026-12-01", "999")];
    expect(monthlyFuelEstimate(entries, "2026-10-01", "USD").amount).toBeCloseTo((60 / 29) * 30);
  });

  it.each([
    ["fewer than 3 fill-ups", [fill("2026-09-01", "30"), fill("2026-09-30", "30")]],
    ["fill-ups spanning less than 28 days", [fill("2026-09-05", "30"), fill("2026-09-20", "30"), fill("2026-09-30", "30")]],
  ])("estimates nothing with %s", (_case, entries) => {
    expect(monthlyFuelEstimate(entries, "2026-10-01", "USD")).toBeNull();
  });
});
