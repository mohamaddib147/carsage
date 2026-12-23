// Tests for the Fuel Log screen (CAR-53): adding and viewing fill-ups, every
// invalid input (zero / negative / missing values, future date), the empty and
// error states, and — for a user with several cars — that the log is switchable
// per car and never mixes one car's fill-ups into another's, even when a slow
// response arrives late. Supabase is mocked. (That another USER can't see these
// rows is a database rule; it is proven against the live project by
// backend/scripts/verify_rls.py — here we check the page only ever asks for the
// caller's own cars and writes the caller's own id.)

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FuelLogPage from "./FuelLogPage.jsx";
import { AuthProvider } from "../auth/AuthContext.jsx";
import CurrencyToggle from "../components/CurrencyToggle.jsx";
import { CurrencyProvider } from "../currency/CurrencyContext.jsx";
import { apiFetch } from "../lib/apiClient.js";
import { CURRENCY_STORAGE_KEY } from "../lib/currency.js";
import { GEMINI_PRIVACY_NOTICE } from "../lib/geminiPrivacyNotice.js";
import { supabase } from "../lib/supabaseClient.js";
import { todayLocal } from "../lib/fuelLog.js";
import { unconvertedMoney } from "../test/priceText.js";

// Step 2's camera scans and the price-per-liter warning both call the
// backend (GET /trip-planner/fuel-prices, POST /fuel-log/scan-pump,
// POST /fuel-log/scan-odometer) through apiFetch — mocked so no real
// network call ever happens in a test. The fuel-prices lookup fires on
// every render once logged in, so it always needs a default reply.
vi.mock("../lib/apiClient.js", () => ({
  apiFetch: vi.fn(),
}));

// jsdom has no createImageBitmap/canvas, so the browser re-encoder is replaced by one
// that returns a small JPEG; lib/photoReencode.test.js tests the real one.
vi.mock("../lib/photoReencode.js", async (importOriginal) => ({
  ...(await importOriginal()),
  reencodeToJpeg: vi.fn(async () => new Blob([new Uint8Array(100)], { type: "image/jpeg" })),
}));

const FUEL_PRICES_REPLY = {
  prices: { "95_octane": { lbp_per_liter: 150_000, usd_per_liter: 1.67 }, "98_octane": { lbp_per_liter: 155_000, usd_per_liter: 1.73 }, diesel: { lbp_per_liter: 140_000, usd_per_liter: 1.56 } },
  lbp_per_usd: 89_700,
};

const USER = { id: "user-123", email: "driver@example.com" };
const CAR_1 = { id: "car-1", make: "Mercedes-Benz", model: "C230 Kompressor", year: 2005 };
const CAR_2 = { id: "car-2", make: "Toyota", model: "Corolla", year: 2020 };

const ROW_A = { id: "log-a", filled_at: "2026-09-01", liters: "30", cost_amount: "45", cost_currency: "USD", created_at: "2026-09-01T09:00:00Z" };
const ROW_B = { id: "log-b", filled_at: "2026-09-21", liters: "19.6", cost_amount: "30", cost_currency: "USD", created_at: "2026-09-21T09:00:00Z" };
const ROW_LBP = { id: "log-c", filled_at: "2026-09-15", liters: "25", cost_amount: "2500000", cost_currency: "LBP", created_at: "2026-09-15T09:00:00Z" };
const ROW_OTHER_CAR = { id: "log-x", filled_at: "2026-09-08", liters: "40", cost_amount: "60", cost_currency: "USD", created_at: "2026-09-08T09:00:00Z" };

vi.mock("../lib/supabaseClient.js", () => ({
  supabase: {
    auth: {
      getSession: vi.fn(),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
    },
    from: vi.fn(),
  },
}));

/**
 * Wires supabase.from() for the cars list and the fuel_logs table.
 * `logsByCar[carId]` is the reply to that car's list query — a {data, error}
 * object, or a Promise for a reply that arrives late. `insertReply(row)` builds
 * the reply to an insert (default: echoes the row back with an id).
 * `deleteReply(id)` builds the reply to a delete (default: the deleted row's id
 * comes back, as PostgREST returns it when row-level security allows the delete).
 */
function mockDatabase({ cars = [CAR_1], logsByCar = {}, insertReply, deleteReply } = {}) {
  const calls = { carsEq: [], logQueries: [], inserts: [], deletes: [] };
  let nextId = 1;

  supabase.from.mockImplementation((table) => {
    if (table === "cars") {
      return {
        select: vi.fn(() => ({
          eq: vi.fn((column, value) => {
            calls.carsEq.push([column, value]);
            return { order: vi.fn().mockResolvedValue({ data: cars, error: null }) };
          }),
        })),
      };
    }
    if (table === "fuel_logs") {
      return {
        select: vi.fn(() => ({
          eq: vi.fn((column, carId) => {
            calls.logQueries.push([column, carId]);
            return { order: vi.fn(() => Promise.resolve(logsByCar[carId] ?? { data: [], error: null })) };
          }),
        })),
        insert: vi.fn((row) => {
          calls.inserts.push(row);
          const reply =
            insertReply?.(row) ??
            { data: { id: `new-${nextId++}`, ...row, created_at: "2026-09-21T12:00:00Z" }, error: null };
          return { select: vi.fn(() => ({ single: vi.fn(() => Promise.resolve(reply)) })) };
        }),
        delete: vi.fn(() => ({
          eq: vi.fn((column, id) => ({
            select: vi.fn((columns) => {
              calls.deletes.push({ column, id, columns });
              return Promise.resolve(deleteReply?.(id) ?? { data: [{ id }], error: null });
            }),
          })),
        })),
      };
    }
    throw new Error(`unexpected table ${table}`);
  });
  return calls;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/fuel-log"]}>
      <AuthProvider><CurrencyProvider>
        <Routes>
          <Route path="/fuel-log" element={<FuelLogPage />} />
          <Route path="/cars/new" element={<p>Car onboarding placeholder</p>} />
        </Routes>
      </CurrencyProvider></AuthProvider>
    </MemoryRouter>,
  );
}

/**
 * Makes inserts into fuel_logs stay pending until `finish()` is called, to test
 * what the page does while a save is in flight. Call after mockDatabase().
 */
function holdInserts(calls) {
  const original = supabase.from.getMockImplementation();
  let finishSave = () => {};
  supabase.from.mockImplementation((table) => {
    const builder = original(table);
    if (table !== "fuel_logs") return builder;
    return {
      ...builder,
      insert: (row) => {
        calls.inserts.push(row);
        const reply = { data: { id: "held", ...row, created_at: "2026-09-21T12:00:00Z" }, error: null };
        return { select: () => ({ single: () => new Promise((resolve) => (finishSave = () => resolve(reply))) }) };
      },
    };
  });
  return { finish: () => finishSave() };
}

/** Every body row of the fill-ups table, each as ALL its cell texts. */
function allCells() {
  return within(screen.getByRole("table"))
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));
}

/**
 * The body rows' date, liters and price cells (the first five columns, the
 * CAR-53/54 part of the table these older tests are about). CAR-61's Odometer
 * and km/L columns come after them and are checked by `odometerCells()`; the
 * full column order is pinned by the CAR-61 header test.
 */
function tableRows() {
  return allCells().map((cells) => cells.slice(0, 5));
}

/** The body rows' CAR-61 cells: [Odometer, km/L] (the Delete column after them is left out). */
function odometerCells() {
  return allCells().map((cells) => cells.slice(5, 7));
}

async function fillForm(user, { liters, cost }) {
  if (liters !== undefined) await user.type(screen.getByLabelText("Liters *"), liters);
  if (cost !== undefined) await user.type(screen.getByLabelText("Cost *"), cost);
}

/**
 * Clicks "Add Fill-Up" and, if the "Skip the odometer?" prompt appears (these tests are about something else and
 * give no reading), confirms it. The prompt itself is tested in its own describe block.
 */
async function addFillUp(user) {
  await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));
  const skip = screen.queryByRole("button", { name: "Save without odometer" });
  if (skip) await user.click(skip);
}

// The fill-up form sits in a <dialog> panel, which jsdom hides while closed. Most tests here are about the form itself,
// so a closed panel stays rendered; the panel's own open/close behaviour is tested through `dialog.open`.
document.head.append(Object.assign(document.createElement("style"), { textContent: "dialog:not([open]) { display: block !important; }" }));

afterEach(() => vi.useRealTimers());
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-29T12:00:00"));
  vi.clearAllMocks();
  supabase.auth.getSession.mockResolvedValue({ data: { session: { user: USER } } });
  apiFetch.mockResolvedValue(FUEL_PRICES_REPLY);
});

describe("FuelLogPage — viewing", () => {
  it("lists the car's fill-ups newest first with date, liters, cost and price per liter (normal case)", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_A, ROW_B, ROW_LBP], error: null } } });

    renderPage();
    await screen.findByRole("table");

    expect(screen.getByRole("columnheader", { name: "Date" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Liters" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Cost" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Price per liter" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Price per 20 L" })).toBeInTheDocument();
    expect(tableRows()).toEqual([
      ["21 Sep 2026", "19.6 L", "$30.00 (2,691,000 LBP)", "$1.53/L (137,296 LBP/L)", "$30.61/20 L (2,745,918 LBP/20 L)"],
      ["15 Sep 2026", "25 L", "$27.87 (2,500,000 LBP)", "$1.11/L (100,000 LBP/L)", "$22.30/20 L (2,000,000 LBP/20 L)"],
      ["1 Sep 2026", "30 L", "$45.00 (4,036,500 LBP)", "$1.50/L (134,550 LBP/L)", "$30.00/20 L (2,691,000 LBP/20 L)"],
    ]);
  });

  it("has one visible history heading, and the table is still named by its caption", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_A, ROW_B], error: null } } });

    renderPage();
    await screen.findByRole("table");

    expect(screen.getAllByRole("heading", { name: /Fill-Up History/ })).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: /^Fill-ups for/ })).not.toBeInTheDocument();
    expect(screen.getByRole("table", { name: "Fill-ups for 2005 Mercedes-Benz C230 Kompressor, newest first" })).toBeInTheDocument();
  });

  it("keeps the explicit table roles and the page's own stylesheet import (the phone layout depends on both)", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_A], error: null } } });

    renderPage();
    const table = await screen.findByRole("table");

    // jsdom applies no CSS, so check the markup that the stylesheet's display changes rely on, and that the file is imported.
    expect(table).toHaveAttribute("role", "table");
    expect(table.querySelectorAll('thead[role="rowgroup"], tbody[role="rowgroup"]')).toHaveLength(2);
    expect(table.querySelectorAll("tr:not([role=row]), th:not([role=columnheader]), tbody td:not([role=cell])")).toHaveLength(0);
    expect(table.closest(".fill-ups")).not.toBeNull();
    const source = readFileSync("src/pages/FuelLogPage.jsx", "utf8");
    expect(source).toMatch(/import "\.\/fuelLogHistory\.css";/);
    expect(readFileSync("src/pages/fuelLogHistory.css", "utf8")).toMatch(/\.fill-ups\b/);
  });

  it("labels every value cell with its column name, for the stacked phone layout", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_A], error: null } } });

    renderPage();
    const table = await screen.findByRole("table");

    const labels = within(table).getAllByRole("cell").map((cell) => cell.getAttribute("data-label"));
    expect(labels).toEqual(["Date", "Liters", "Cost", "Price per liter", "Price per 20 L", "Odometer", "km/L", null]);
  });

  it("marks a missing odometer for the phone layout (hidden from sight, still in the table) and keeps the Full tank dot out of the reading", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [{ ...ROW_A, full_tank: true }, { ...ROW_B, odometer_km: 84250 }], error: null } } });

    renderPage();
    const table = await screen.findByRole("table");

    expect(within(table).getByText("84,250 km")).not.toHaveClass("fuel-log-table__none");
    const noReading = within(table).getAllByRole("row")[2].querySelector('td[data-label="Odometer"]');
    expect(noReading).toHaveClass("fuel-log-table__none");
    expect(noReading).toHaveTextContent("-");
    expect(within(table).getByText("Full tank").querySelector(".fuel-log-table__dot")).toHaveAttribute("aria-hidden", "true");
  });

  it("flags the history box with data-scrolls only while the table is wider than it", async () => {
    const callbacks = [];
    vi.stubGlobal("ResizeObserver", class { constructor(callback) { this.callback = callback; } observe(target) { if (target.classList?.contains("fill-ups")) callbacks.push(this.callback); } disconnect() {} });
    // The re-check runs on the next frame (so toggling the hint inside the observer callback cannot loop); run it now.
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { callback(0); return 1; });
    let tableWidth = 1181;
    const scrollWidth = vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(() => tableWidth);
    const clientWidth = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(976);
    try {
      mockDatabase({ logsByCar: { "car-1": { data: [ROW_A], error: null } } });

      renderPage();
      const region = (await screen.findByRole("table")).closest(".fill-ups");
      expect(region).toHaveAttribute("data-scrolls");

      tableWidth = 900; // fits now (a wider window)
      act(() => callbacks.forEach((callback) => callback()));
      expect(region).not.toHaveAttribute("data-scrolls");
    } finally {
      scrollWidth.mockRestore();
      clientWidth.mockRestore();
      window.requestAnimationFrame.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("puts the table in a keyboard-focusable, labelled scroll region with a name of its own (CAR-72)", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_A, ROW_B], error: null } } });

    renderPage();
    await screen.findByRole("table");

    const region = screen.getByRole("region", { name: "Fill-up history table" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region).toContainElement(screen.getByRole("table"));
    region.focus();
    expect(region).toHaveFocus();
    // The section around it is already a landmark named "Fill-up history"; two with one name would confuse a landmark list.
    expect(screen.getAllByRole("region", { name: /^Fill-up history/ }).map((el) => el.getAttribute("aria-label"))).toEqual(
      expect.arrayContaining(["Fill-up history", "Fill-up history table"]),
    );
    expect(screen.getAllByRole("region", { name: "Fill-up history table" })).toHaveLength(1);
  });

  it("asks only for the signed-in user's cars, and each car's log by that car's id", async () => {
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ROW_B], error: null } } });

    renderPage();
    await screen.findByRole("table");

    expect(calls.carsEq).toEqual([["user_id", "user-123"]]);
    expect(calls.logQueries).toEqual([["car_id", "car-1"]]);
  });

  it("with one car shows its name instead of a selector", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_B], error: null } } });

    renderPage();
    await screen.findByRole("table");

    expect(screen.queryByLabelText("Car")).not.toBeInTheDocument();
    expect(screen.getAllByText("2005 Mercedes-Benz C230 Kompressor").length).toBeGreaterThan(0);
  });

  it("shows a friendly empty state with an 'Add your first fill-up' prompt for a car with no fill-ups", async () => {
    const user = userEvent.setup();
    mockDatabase();

    renderPage();

    expect(await screen.findByText("No fill-ups logged yet")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add your first fill-up" }));
    expect(screen.getByLabelText("Liters *")).toHaveFocus();
  });

  it("shows the empty state and no form when the user has no car yet", async () => {
    mockDatabase({ cars: [] });

    renderPage();

    expect(await screen.findByRole("link", { name: "Add Your Car" })).toHaveAttribute("href", "/cars/new");
    expect(screen.queryByLabelText("Liters *")).not.toBeInTheDocument();
  });

  it("shows a friendly message, never the database's wording, if the fill-ups can't be loaded", async () => {
    mockDatabase({
      logsByCar: { "car-1": { data: null, error: { code: "XX000", message: 'relation "public.fuel_logs" does not exist' } } },
    });

    renderPage();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load your fill-ups. Please try again.");
    expect(alert).not.toHaveTextContent(/relation|public\./);
    expect(screen.queryByText("No fill-ups logged yet")).not.toBeInTheDocument();
  });
});

describe("FuelLogPage — adding a fill-up", () => {
  it("defaults the date to today", async () => {
    mockDatabase();

    renderPage();

    expect(await screen.findByLabelText("Date *")).toHaveValue(todayLocal());
  });

  it("saves the entry with the caller's own ids and shows it in the list (normal case)", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ROW_A], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "19.6", cost: "30" });
    await addFillUp(user);

    expect(calls.inserts).toEqual([
      {
        user_id: "user-123",
        car_id: "car-1",
        filled_at: todayLocal(),
        liters: 19.6,
        cost_amount: 30,
        cost_currency: "USD",
      },
    ]);
    expect(await screen.findByRole("status")).toHaveTextContent("Fill-up added.");
    expect(tableRows()).toEqual([
      [expect.stringMatching(/^\d{1,2} [A-Z][a-z]{2} \d{4}$/), "19.6 L", "$30.00 (2,691,000 LBP)", "$1.53/L (137,296 LBP/L)", "$30.61/20 L (2,745,918 LBP/20 L)"],
      ["1 Sep 2026", "30 L", "$45.00 (4,036,500 LBP)", "$1.50/L (134,550 LBP/L)", "$30.00/20 L (2,691,000 LBP/20 L)"],
    ]);
    // the form is ready for the next one
    expect(screen.getByLabelText("Liters *")).toHaveValue(null);
    expect(screen.getByLabelText("Cost *")).toHaveValue(null);
  });

  it("removes the empty state once the first fill-up is added", async () => {
    const user = userEvent.setup();
    mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await fillForm(user, { liters: "20", cost: "30" });
    await addFillUp(user);

    expect(await screen.findByRole("table")).toBeInTheDocument();
    expect(screen.queryByText("No fill-ups logged yet")).not.toBeInTheDocument();
  });

  it("saves a cost typed in LBP as LBP", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await user.selectOptions(screen.getByLabelText("Currency of the cost"), "LBP");
    await fillForm(user, { liters: "25", cost: "2700000" });
    await addFillUp(user);

    expect(calls.inserts[0]).toMatchObject({ cost_amount: 2700000, cost_currency: "LBP", liters: 25 });
    expect(await screen.findByRole("table")).toBeInTheDocument();
    expect(tableRows()[0].slice(1)).toEqual(["25 L", "$30.10 (2,700,000 LBP)", "$1.20/L (108,000 LBP/L)", "$24.08/20 L (2,160,000 LBP/20 L)"]);
  });

  it("puts a fill-up dated earlier below the newer ones", async () => {
    const user = userEvent.setup();
    vi.setSystemTime(new Date("2026-09-29T12:00:00"));
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_B, ROW_A], error: null } } });

    renderPage();
    await screen.findByRole("table");
    fireEvent.change(screen.getByLabelText("Date *"), { target: { value: "2026-09-10" } });
    await fillForm(user, { liters: "10", cost: "15" });
    await addFillUp(user);

    await screen.findByRole("status");
    expect(tableRows().map((row) => row[0])).toEqual(["21 Sep 2026", "10 Sep 2026", "1 Sep 2026"]);
  });

  it("shows the plain-language message, never the database's, when saving is refused", async () => {
    const user = userEvent.setup();
    mockDatabase({
      logsByCar: { "car-1": { data: [ROW_A], error: null } },
      insertReply: () => ({
        data: null,
        error: { code: "42501", message: 'new row violates row-level security policy for table "fuel_logs"' },
      }),
    });

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "19.6", cost: "30" });
    await addFillUp(user);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("You don't have permission to do that.");
    expect(alert).not.toHaveTextContent(/row-level|fuel_logs|violates/i);
    expect(tableRows()).toHaveLength(1); // nothing was added
    expect(screen.getByLabelText("Liters *")).toHaveValue(19.6); // what was typed is kept
  });

  it("describes a database rule violation in plain words", async () => {
    const user = userEvent.setup();
    mockDatabase({
      insertReply: () => ({ data: null, error: { code: "23514", message: 'violates check constraint "fuel_logs_liters_range_check"' } }),
    });

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await fillForm(user, { liters: "19.6", cost: "30" });
    await addFillUp(user);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/outside the allowed range/i);
    expect(alert).not.toHaveTextContent(/fuel_logs_liters_range_check/);
  });

  it("disables the button while saving so a double click can't add the entry twice", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();
    const save = holdInserts(calls);

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await fillForm(user, { liters: "19.6", cost: "30" });
    await addFillUp(user);

    expect(await screen.findByRole("button", { name: "Saving..." })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Saving..." }));
    expect(calls.inserts).toHaveLength(1);

    await act(async () => save.finish());
    expect(await screen.findByRole("button", { name: "Add Fill-Up" })).toBeEnabled();
  });
});

describe("FuelLogPage — invalid input is refused before anything is saved", () => {
  it.each([
    ["zero liters", { liters: "0", cost: "30" }, "Liters must be a number greater than 0."],
    ["negative liters", { liters: "-5", cost: "30" }, "Liters must be a number greater than 0."],
    ["missing liters", { cost: "30" }, "Liters are required."],
    ["zero cost", { liters: "20", cost: "0" }, "Cost must be a number greater than 0."],
    ["negative cost", { liters: "20", cost: "-1" }, "Cost must be a number greater than 0."],
    ["missing cost", { liters: "20" }, "Cost is required."],
    ["more liters than any tank", { liters: "201", cost: "30" }, "Liters must be 200 or less."],
    ["an absurd cost", { liters: "20", cost: "10000000000000" }, "That cost is too large."],
  ])("%s", async (_label, values, message) => {
    const user = userEvent.setup();
    const calls = mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await fillForm(user, values);
    await addFillUp(user);

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(calls.inserts).toEqual([]);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("refuses a missing date", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    fireEvent.change(screen.getByLabelText("Date *"), { target: { value: "" } });
    await fillForm(user, { liters: "20", cost: "30" });
    await addFillUp(user);

    expect(await screen.findByText("Choose the date of the fill-up.")).toBeInTheDocument();
    expect(calls.inserts).toEqual([]);
  });

  it("refuses a date in the future", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    fireEvent.change(screen.getByLabelText("Date *"), { target: { value: "2999-01-01" } });
    await fillForm(user, { liters: "20", cost: "30" });
    await addFillUp(user);

    expect(await screen.findByText("The date can't be in the future.")).toBeInTheDocument();
    expect(calls.inserts).toEqual([]);
  });

  it("flags every empty field at once when the form is submitted blank", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await addFillUp(user);

    expect(await screen.findByText("Liters are required.")).toBeInTheDocument();
    expect(screen.getByText("Cost is required.")).toBeInTheDocument();
    expect(calls.inserts).toEqual([]);
  });

  it("clears the messages once a valid entry is saved", async () => {
    const user = userEvent.setup();
    mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await addFillUp(user);
    await screen.findByText("Liters are required.");
    await fillForm(user, { liters: "20", cost: "30" });
    await addFillUp(user);

    await screen.findByRole("status");
    expect(screen.queryByText("Liters are required.")).not.toBeInTheDocument();
  });
});

describe("FuelLogPage — several cars", () => {
  const TWO_CARS = {
    cars: [CAR_1, CAR_2],
    logsByCar: {
      "car-1": { data: [ROW_B, ROW_A], error: null },
      "car-2": { data: [ROW_OTHER_CAR], error: null },
    },
  };

  it("offers a car selector, starting on the first car", async () => {
    mockDatabase(TWO_CARS);

    renderPage();

    const select = await screen.findByLabelText("Car");
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "2005 Mercedes-Benz C230 Kompressor",
      "2020 Toyota Corolla",
    ]);
    expect(select).toHaveValue("car-1");
    await screen.findByRole("table");
    expect(tableRows()).toHaveLength(2);
  });

  it("switches to the other car's fill-ups and never shows the first car's alongside them", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase(TWO_CARS);

    renderPage();
    await screen.findByRole("table");
    await user.selectOptions(screen.getByLabelText("Car"), "car-2");

    await waitFor(() => expect(tableRows()).toEqual([["8 Sep 2026", "40 L", "$60.00 (5,382,000 LBP)", "$1.50/L (134,550 LBP/L)", "$30.00/20 L (2,691,000 LBP/20 L)"]]));
    expect(screen.queryByText("21 Sep 2026")).not.toBeInTheDocument();
    expect(screen.queryByText("1 Sep 2026")).not.toBeInTheDocument();
    expect(calls.logQueries).toEqual([["car_id", "car-1"], ["car_id", "car-2"]]);

    await user.selectOptions(screen.getByLabelText("Car"), "car-1");
    await waitFor(() => expect(tableRows()).toHaveLength(2));
    expect(screen.queryByText("8 Sep 2026")).not.toBeInTheDocument();
  });

  it("shows the empty state for a car with no fill-ups even though the other car has some", async () => {
    const user = userEvent.setup();
    mockDatabase({ ...TWO_CARS, logsByCar: { "car-1": { data: [ROW_B], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await user.selectOptions(screen.getByLabelText("Car"), "car-2");

    expect(await screen.findByText("No fill-ups logged yet")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("saves a new fill-up against the car that is selected", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase(TWO_CARS);

    renderPage();
    await screen.findByRole("table");
    await user.selectOptions(screen.getByLabelText("Car"), "car-2");
    await waitFor(() => expect(tableRows()).toHaveLength(1));
    await fillForm(user, { liters: "15", cost: "22" });
    await addFillUp(user);

    await screen.findByRole("status");
    expect(calls.inserts[0]).toMatchObject({ car_id: "car-2", user_id: "user-123" });
    expect(tableRows()).toHaveLength(2); // car 2's own entry + the new one
    await user.selectOptions(screen.getByLabelText("Car"), "car-1");
    await waitFor(() => expect(tableRows().map((row) => row[0])).toEqual(["21 Sep 2026", "1 Sep 2026"]));
  });

  it("hides the first car's fill-ups the moment the user switches, while the other car's are still loading", async () => {
    const user = userEvent.setup();
    let answerCar2;
    mockDatabase({
      cars: [CAR_1, CAR_2],
      logsByCar: {
        "car-1": { data: [ROW_B, ROW_A], error: null },
        "car-2": new Promise((resolve) => (answerCar2 = resolve)), // still on its way
      },
    });

    renderPage();
    await screen.findByRole("table");
    await user.selectOptions(screen.getByLabelText("Car"), "car-2");

    expect(screen.getByText("Loading fill-ups...")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText("21 Sep 2026")).not.toBeInTheDocument();
    expect(screen.queryByText("No fill-ups logged yet")).not.toBeInTheDocument(); // not a false "empty" either

    await act(async () => answerCar2({ data: [ROW_OTHER_CAR], error: null }));
    expect(tableRows()).toEqual([["8 Sep 2026", "40 L", "$60.00 (5,382,000 LBP)", "$1.50/L (134,550 LBP/L)", "$30.00/20 L (2,691,000 LBP/20 L)"]]);
  });

  it("ignores a slow answer for a car the user has already switched away from", async () => {
    const user = userEvent.setup();
    let answerCar1;
    mockDatabase({
      cars: [CAR_1, CAR_2],
      logsByCar: {
        "car-1": new Promise((resolve) => (answerCar1 = resolve)), // arrives late
        "car-2": { data: [ROW_OTHER_CAR], error: null },
      },
    });

    renderPage();
    await user.selectOptions(await screen.findByLabelText("Car"), "car-2");
    await waitFor(() => expect(tableRows()).toEqual([["8 Sep 2026", "40 L", "$60.00 (5,382,000 LBP)", "$1.50/L (134,550 LBP/L)", "$30.00/20 L (2,691,000 LBP/20 L)"]]));

    await act(async () => answerCar1({ data: [ROW_A, ROW_B], error: null })); // car 1's reply lands now

    expect(tableRows()).toEqual([["8 Sep 2026", "40 L", "$60.00 (5,382,000 LBP)", "$1.50/L (134,550 LBP/L)", "$30.00/20 L (2,691,000 LBP/20 L)"]]);
    expect(screen.queryByText("21 Sep 2026")).not.toBeInTheDocument();
  });

  it("does not drop a save that finishes after a car switch into the other car's list", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase(TWO_CARS);
    const save = holdInserts(calls);

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "12", cost: "18" });
    await addFillUp(user); // saving for car 1 ...
    await user.selectOptions(screen.getByLabelText("Car"), "car-2"); // ... then switch to car 2
    await waitFor(() => expect(tableRows()).toEqual([["8 Sep 2026", "40 L", "$60.00 (5,382,000 LBP)", "$1.50/L (134,550 LBP/L)", "$30.00/20 L (2,691,000 LBP/20 L)"]]));

    await act(async () => save.finish());

    expect(calls.inserts[0].car_id).toBe("car-1");
    expect(tableRows()).toEqual([["8 Sep 2026", "40 L", "$60.00 (5,382,000 LBP)", "$1.50/L (134,550 LBP/L)", "$30.00/20 L (2,691,000 LBP/20 L)"]]); // car 2's list is untouched
  });
});

describe("FuelLogPage — currency toggle (CAR-54)", () => {
  /** Renders the page with the currency provider and the header switch. */
  function renderWithCurrency({ stored } = {}) {
    window.localStorage.clear();
    if (stored) window.localStorage.setItem(CURRENCY_STORAGE_KEY, stored);
    return render(
      <MemoryRouter initialEntries={["/fuel-log"]}>
        <AuthProvider>
          <CurrencyProvider>
            <CurrencyToggle />
            <Routes>
              <Route path="/fuel-log" element={<FuelLogPage />} />
            </Routes>
          </CurrencyProvider>
        </AuthProvider>
      </MemoryRouter>,
    );
  }

  const LOGS = { logsByCar: { "car-1": { data: [ROW_B, ROW_LBP], error: null } } };
  const moneyCells = () => tableRows().map((row) => row.slice(2));

  it("shows each fill-up's cost and price per liter dollars-first by default", async () => {
    mockDatabase(LOGS);
    renderWithCurrency();
    await screen.findByRole("table");

    expect(moneyCells()).toEqual([
      ["$30.00 (2,691,000 LBP)", "$1.53/L (137,296 LBP/L)", "$30.61/20 L (2,745,918 LBP/20 L)"],
      ["$27.87 (2,500,000 LBP)", "$1.11/L (100,000 LBP/L)", "$22.30/20 L (2,000,000 LBP/20 L)"],
    ]);
  });

  it("shows them pounds-first when LBP is primary — the same amounts, an entry typed in either currency", async () => {
    mockDatabase(LOGS);
    renderWithCurrency({ stored: "LBP" });
    await screen.findByRole("table");

    expect(moneyCells()).toEqual([
      ["2,691,000 LBP ($30.00)", "137,296 LBP/L ($1.53/L)", "2,745,918 LBP/20 L ($30.61/20 L)"],
      ["2,500,000 LBP ($27.87)", "100,000 LBP/L ($1.11/L)", "2,000,000 LBP/20 L ($22.30/20 L)"],
    ]);
  });

  it("flips the table when the header switch is used", async () => {
    const user = userEvent.setup();
    mockDatabase(LOGS);
    renderWithCurrency();
    await screen.findByRole("table");

    await user.click(screen.getByRole("button", { name: "LBP" }));
    expect(moneyCells()[0]).toEqual(["2,691,000 LBP ($30.00)", "137,296 LBP/L ($1.53/L)", "2,745,918 LBP/20 L ($30.61/20 L)"]);

    await user.click(screen.getByRole("button", { name: "USD" }));
    expect(moneyCells()[0]).toEqual(["$30.00 (2,691,000 LBP)", "$1.53/L (137,296 LBP/L)", "$30.61/20 L (2,745,918 LBP/20 L)"]);
  });

  it("starts the form's cost currency on the primary currency and follows the switch", async () => {
    const user = userEvent.setup();
    mockDatabase();
    renderWithCurrency({ stored: "LBP" });
    const currencyBox = await screen.findByLabelText("Currency of the cost");

    expect(currencyBox).toHaveValue("LBP");
    await user.click(screen.getByRole("button", { name: "USD" }));
    expect(currencyBox).toHaveValue("USD");
  });

  it("stops following the switch once the user picks a currency for the cost themselves", async () => {
    const user = userEvent.setup();
    mockDatabase();
    renderWithCurrency();
    const currencyBox = await screen.findByLabelText("Currency of the cost");

    await user.selectOptions(currencyBox, "LBP");
    await user.click(screen.getByRole("button", { name: "USD" })); // header stays USD ...
    await user.click(screen.getByRole("button", { name: "LBP" }));
    await user.click(screen.getByRole("button", { name: "USD" }));

    expect(currencyBox).toHaveValue("LBP"); // ... the entry keeps the user's own pick
  });

  it("saves what was typed in the currency shown in the form, whatever the primary currency", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();
    renderWithCurrency({ stored: "LBP" });
    await screen.findByText("No fill-ups logged yet");

    await user.type(screen.getByLabelText("Liters *"), "20");
    await user.type(screen.getByLabelText("Cost *"), "1800000");
    await addFillUp(user);

    await screen.findByRole("status");
    expect(calls.inserts[0]).toMatchObject({ cost_amount: 1800000, cost_currency: "LBP" });
    expect(moneyCells()[0]).toEqual(["1,800,000 LBP ($20.07)", "90,000 LBP/L ($1.00/L)", "1,800,000 LBP/20 L ($20.07/20 L)"]);
  });
});

describe("FuelLogPage — price per 20 liters (CAR-53 addition)", () => {
  // Lebanese fuel prices are posted per 20-liter canister, so each entry shows that beside the per-liter figure.
  function renderWithCurrency({ stored } = {}) {
    window.localStorage.clear();
    if (stored) window.localStorage.setItem(CURRENCY_STORAGE_KEY, stored);
    return render(
      <MemoryRouter initialEntries={["/fuel-log"]}>
        <AuthProvider>
          <CurrencyProvider>
            <CurrencyToggle />
            <Routes>
              <Route path="/fuel-log" element={<FuelLogPage />} />
            </Routes>
          </CurrencyProvider>
        </AuthProvider>
      </MemoryRouter>,
    );
  }

  it("has a 'Price per 20 L' column right after 'Price per liter'", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_B], error: null } } });
    renderWithCurrency();
    await screen.findByRole("table");

    const headers = screen.getAllByRole("columnheader").map((header) => header.textContent);
    // CAR-61 appended Odometer and km/L after these; this test is about the first five.
    expect(headers.slice(0, 5)).toEqual(["Date", "Liters", "Cost", "Price per liter", "Price per 20 L"]);
  });

  it("shows each entry's price per 20 liters next to its price per liter, in its own currency and converted", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_A, ROW_B, ROW_LBP], error: null } } });
    renderWithCurrency();
    await screen.findByRole("table");

    expect(tableRows().map((row) => row.slice(3))).toEqual([
      ["$1.53/L (137,296 LBP/L)", "$30.61/20 L (2,745,918 LBP/20 L)"], // 19.6 L for $30
      ["$1.11/L (100,000 LBP/L)", "$22.30/20 L (2,000,000 LBP/20 L)"], // 25 L for 2,500,000 LBP
      ["$1.50/L (134,550 LBP/L)", "$30.00/20 L (2,691,000 LBP/20 L)"], // 30 L for $45
    ]);
  });

  it("is exactly the price per liter times 20, computed from the entry (not from the rounded per-liter text)", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_B], error: null } } });
    renderWithCurrency();
    await screen.findByRole("table");

    // 19.6 L for $30: $1.53/L shown, but 20 L is $30.61 (30 / 19.6 x 20), not 1.53 x 20 = $30.60
    const per20 = tableRows()[0][4];
    expect(per20).toContain("$30.61/20 L");
    expect(per20).not.toContain("$30.60");
  });

  it("follows the currency switch like every other price", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_B], error: null } } });
    renderWithCurrency();
    await screen.findByRole("table");

    await user.click(screen.getByRole("button", { name: "LBP" }));
    expect(tableRows()[0][4]).toBe("2,745,918 LBP/20 L ($30.61/20 L)");

    await user.click(screen.getByRole("button", { name: "USD" }));
    expect(tableRows()[0][4]).toBe("$30.61/20 L (2,745,918 LBP/20 L)");
  });

  it("shows the per-20-liters price of a fill-up the moment it is added", async () => {
    const user = userEvent.setup();
    mockDatabase();
    renderWithCurrency();
    await screen.findByText("No fill-ups logged yet");

    await user.type(screen.getByLabelText("Liters *"), "19.6");
    await user.type(screen.getByLabelText("Cost *"), "30");
    await addFillUp(user);

    await screen.findByRole("status");
    expect(tableRows()[0].slice(3)).toEqual(["$1.53/L (137,296 LBP/L)", "$30.61/20 L (2,745,918 LBP/20 L)"]);
  });

  it("a fill-up of exactly 20 liters shows the same figure for the fill and per 20 liters", async () => {
    mockDatabase({
      logsByCar: { "car-1": { data: [{ ...ROW_A, id: "twenty", liters: "20", cost_amount: "30" }], error: null } },
    });
    renderWithCurrency();
    await screen.findByRole("table");

    expect(tableRows()[0].slice(2)).toEqual([
      "$30.00 (2,691,000 LBP)",
      "$1.50/L (134,550 LBP/L)",
      "$30.00/20 L (2,691,000 LBP/20 L)",
    ]);
  });

  it("shows a dash instead of a broken figure when the price can't be worked out", async () => {
    mockDatabase({
      logsByCar: { "car-1": { data: [{ ...ROW_A, id: "zero", liters: "0", cost_amount: "30" }], error: null } },
    });
    renderWithCurrency();
    await screen.findByRole("table");

    expect(tableRows()[0].slice(3)).toEqual(["-", "-"]);
    expect(screen.getByRole("table")).not.toHaveTextContent(/NaN|Infinity/);
  });

  it("draws no money on the Fuel Log except through <Price> (so the switch reaches every figure)", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_A, ROW_B, ROW_LBP], error: null } } });
    renderWithCurrency();
    await screen.findByRole("table");

    expect(unconvertedMoney(document.body)).toEqual([]);
  });
});

describe("FuelLogPage — fill-up history bar chart (mentor feedback: replaces the price-per-liter line chart)", () => {
  beforeEach(() => window.localStorage.clear());

  it("shows the chart, scoped to the selected car, with a single fill-up — one bar is a history too", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_A], error: null } } });

    renderPage();
    await screen.findByRole("table");

    expect(
      screen.getByRole("heading", { name: "Fill-Up History for 2005 Mercedes-Benz C230 Kompressor" }),
    ).toBeInTheDocument();
  });

  it("still shows the chart with several fill-ups", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_A, ROW_B], error: null } } });

    renderPage();
    await screen.findByRole("table");

    expect(screen.getByText(/Fill-Up History/)).toBeInTheDocument();
  });

  it("does not show a chart, or crash, for a car with no fill-ups yet", async () => {
    mockDatabase();

    renderPage();

    expect(await screen.findByText("No fill-ups logged yet")).toBeInTheDocument();
    expect(screen.queryByText(/Fill-Up History/)).not.toBeInTheDocument();
  });

  it("still plots a fill-up with an unusable price (e.g. zero liters) — liters is the value shown, not price", async () => {
    mockDatabase({
      logsByCar: { "car-1": { data: [{ ...ROW_A, id: "zero", liters: "0" }], error: null } },
    });

    renderPage();
    await screen.findByRole("table");

    expect(screen.getByText(/Fill-Up History/)).toBeInTheDocument();
  });

  it("only charts the selected car's fill-ups, and switches when the car does", async () => {
    const user = userEvent.setup();
    mockDatabase({
      cars: [CAR_1, CAR_2],
      logsByCar: {
        "car-1": { data: [ROW_A, ROW_B], error: null },
        "car-2": { data: [], error: null }, // no fill-ups — no chart for car 2
      },
    });

    renderPage();
    await screen.findByRole("table");
    expect(screen.getByText(/Fill-Up History/)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Car"), "car-2");
    await screen.findByText("No fill-ups logged yet");
    expect(screen.queryByText(/Fill-Up History/)).not.toBeInTheDocument();
  });

  it("names what it's showing, in the primary currency", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_A, ROW_B], error: null } } });

    renderPage();
    await screen.findByRole("table");

    expect(
      screen.getByText("Liters filled at each fill-up. Hover or tap a bar for the date, liters and cost, in USD."),
    ).toBeInTheDocument();
  });
});

describe("FuelLogPage — odometer readings and real km/L (CAR-61)", () => {
  const RATED_CAR = { ...CAR_1, fuel_efficiency: 12 };
  // The ticket's example: 84,250 -> 84,610 km = 360 km on 40 L = 9.0 km/L.
  beforeEach(() => vi.setSystemTime(new Date("2026-10-29T12:00:00")));
  const ODO_1 = { id: "odo-1", filled_at: "2026-10-01", liters: "35", cost_amount: "50", cost_currency: "USD", created_at: "2026-10-01T09:00:00Z", full_tank: true, odometer_km: 84250 };
  const ODO_2 = { id: "odo-2", filled_at: "2026-10-09", liters: "40", cost_amount: "57", cost_currency: "USD", created_at: "2026-10-09T09:00:00Z", full_tank: true, odometer_km: 84610 };
  const LEGACY = { ...ROW_A, filled_at: "2026-10-01", odometer_km: null };

  async function typeOdometer(user, text) {
    await user.type(screen.getByLabelText("Odometer (km)"), text);
  }

  function setDate(value) {
    fireEvent.change(screen.getByLabelText("Date *"), { target: { value } });
  }

  function averageBlock() {
    return screen.getByText(/Your real average/).closest(".fuel-log-real-average");
  }

  it("adds Odometer and km/L columns after the existing ones, in this order", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [LEGACY], error: null } } });

    renderPage();
    await screen.findByRole("table");

    // "Actions" (screen-reader only) is PLAN-05's Delete column, last as on the Expenses table.
    expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
      "Date", "Liters", "Cost", "Price per liter", "Price per 20 L", "Odometer", "km/L", "Actions",
    ]);
  });

  it("shows dashes and no average for older fill-ups without a reading (legacy rows)", async () => {
    mockDatabase({ cars: [RATED_CAR], logsByCar: { "car-1": { data: [{ ...ROW_B, filled_at: "2026-10-21" }, LEGACY], error: null } } });

    renderPage();
    await screen.findByRole("table");

    expect(odometerCells()).toEqual([["-", "-"], ["-", "-"]]);
    expect(screen.queryByText(/Your real average/)).not.toBeInTheDocument();
    expect(screen.getByText(/previous confirmed full tank/)).toBeInTheDocument();
  });

  it("shows km/L on the later of two readings and the real vs rated average (normal case)", async () => {
    mockDatabase({ cars: [RATED_CAR], logsByCar: { "car-1": { data: [ODO_2, ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");

    // Newest first: the 9 Oct fill-up closes the 360 km / 40 L interval.
    expect(odometerCells()).toEqual([["84,610 km", "9.0"], ["84,250 km", "-"]]);
    expect(averageBlock()).toHaveTextContent("Your real average: 9.0 km/L (rated: 12.0 km/L)");
    expect(averageBlock()).toHaveTextContent("Based on 1 measured interval over 360 km. Trip Planner starts using it after 3 full-to-full intervals and 500 km.");
  });

  it("says so plainly when the car has no rated figure, never NaN or 0", async () => {
    mockDatabase({ cars: [{ ...CAR_1, fuel_efficiency: null }], logsByCar: { "car-1": { data: [ODO_2, ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");

    expect(averageBlock()).toHaveTextContent("9.0 km/L (no rated figure set for this car)");
    expect(averageBlock()).not.toHaveTextContent(/NaN|rated: 0/);
  });

  it("flags an implausible interval in its row and leaves it out of the average", async () => {
    // 84,610 -> 846,100 is an extra digit: 761,490 km on 30 L.
    const typo = { id: "odo-3", filled_at: "2026-10-15", liters: "30", cost_amount: "40", cost_currency: "USD", created_at: "2026-10-15T09:00:00Z", full_tank: true, odometer_km: 846100 };
    mockDatabase({ cars: [RATED_CAR], logsByCar: { "car-1": { data: [typo, ODO_2, ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");

    expect(odometerCells()[0]).toEqual(["846,100 km", "- (check reading)"]);
    expect(averageBlock()).toHaveTextContent("Your real average: 9.0 km/L");
  });

  it("shows a partial-fill step (kept by the average) as a plain dash with a tooltip, not 'check reading'", async () => {
    // Small top-up (500 km / 8 L = 62.5, out of band) merges with the big fill
    // (500 km / 58 L = 8.6); the average keeps it, so its row is not an error.
    const anchor = { id: "pf1", filled_at: "2026-10-01", liters: "30", cost_amount: "20", cost_currency: "USD", created_at: "2026-10-01T09:00:00Z", full_tank: true, odometer_km: 10000 };
    const topUp = { id: "pf2", filled_at: "2026-10-10", liters: "8", cost_amount: "6", cost_currency: "USD", created_at: "2026-10-10T09:00:00Z", full_tank: false, odometer_km: 10500 };
    const bigFill = { id: "pf3", filled_at: "2026-10-20", liters: "58", cost_amount: "45", cost_currency: "USD", created_at: "2026-10-20T09:00:00Z", full_tank: true, odometer_km: 11000 };
    mockDatabase({ cars: [RATED_CAR], logsByCar: { "car-1": { data: [bigFill, topUp, anchor], error: null } } });

    renderPage();
    await screen.findByRole("table");

    // Newest first: big fill (8.6), top-up (merged dash), anchor (no step).
    expect(odometerCells()).toEqual([["11,000 km", "15.2"], ["10,500 km", "-"], ["10,000 km", "-"]]);
    expect(screen.getByTitle("Counted as part of a partial fill in your average.")).toBeInTheDocument();
    expect(screen.queryByText("- (check reading)")).not.toBeInTheDocument();
    expect(averageBlock()).toHaveTextContent("Your real average: 15.2 km/L");
  });

  it("saves the reading as a number with the fill-up", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ cars: [RATED_CAR], logsByCar: { "car-1": { data: [ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "40", cost: "57" });
    await typeOdometer(user, "84610");
    expect(screen.getByLabelText("Odometer (km)")).toHaveValue("84,610"); // thousand separators
    await addFillUp(user);

    expect(calls.inserts).toHaveLength(1);
    expect(calls.inserts[0]).toMatchObject({ car_id: "car-1", liters: 40, odometer_km: 84610 });
    await screen.findByRole("status");
    expect(screen.getByLabelText("Odometer (km)")).toHaveValue(""); // ready for the next one
  });

  it("leaves odometer_km out entirely when no reading is given (stored exactly as before)", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await fillForm(user, { liters: "20", cost: "30" });
    await addFillUp(user);

    await screen.findByRole("status");
    expect(calls.inserts[0]).not.toHaveProperty("odometer_km");
  });

  it.each([
    ["above the 2,000,000 km limit", "2000001", /too large/],
    ["zero", "0", /must be greater than 0/],
  ])("refuses a reading %s outright, without saving (the database would reject it)", async (_label, reading, message) => {
    const user = userEvent.setup();
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "40", cost: "57" });
    await typeOdometer(user, reading);
    await addFillUp(user);

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByLabelText("Odometer (km)")).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByRole("button", { name: "Save anyway" })).not.toBeInTheDocument();
    expect(calls.inserts).toEqual([]);
  });

  it.each([
    ["lower than the previous reading", "84000", /^This isn't higher than your previous reading of 84,250 km \(1 Oct 2026\)/],
    ["equal to the previous reading", "84250", /^This isn't higher than your previous reading of 84,250 km/],
  ])("warns about a reading %s, and only saves it after 'Save anyway'", async (_label, reading, message) => {
    const user = userEvent.setup();
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "40", cost: "57" });
    await typeOdometer(user, reading);
    await addFillUp(user);

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByLabelText("Odometer (km)")).not.toHaveAttribute("aria-invalid");
    expect(calls.inserts).toEqual([]); // nothing saved until the user confirms

    await user.click(screen.getByRole("button", { name: "Save anyway" }));

    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(calls.inserts[0]).toMatchObject({ odometer_km: Number(reading) });
    expect(await screen.findByRole("status")).toHaveTextContent("Fill-up added.");
  });

  it("drops the warning (and its Save anyway) as soon as the reading is changed", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "40", cost: "57" });
    await typeOdometer(user, "8400"); // missing a digit
    await addFillUp(user);
    await screen.findByRole("button", { name: "Save anyway" });

    await typeOdometer(user, "0"); // now 84,000... still lower, but a NEW reading: confirm again
    expect(screen.queryByRole("button", { name: "Save anyway" })).not.toBeInTheDocument();
    expect(calls.inserts).toEqual([]);
  });

  it("warns about a backdated reading that isn't below a later one, and saves it after 'Save anyway'", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ODO_2, ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");
    setDate("2026-10-05"); // between the two existing readings
    await fillForm(user, { liters: "20", cost: "30" });
    await typeOdometer(user, "84700");
    await addFillUp(user);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This isn't lower than your later reading of 84,610 km (9 Oct 2026). Check the reading and the date.",
    );
    expect(calls.inserts).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Save anyway" }));
    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(calls.inserts[0]).toMatchObject({ filled_at: "2026-10-05", odometer_km: 84700 });
  });

  it("covers a typo in the very FIRST reading: the correct one after it can still be saved", async () => {
    const user = userEvent.setup();
    // The car's only reading is a typo (an extra digit); it has no earlier
    // reading, so nothing can flag it. The real mileage must still be savable.
    const firstTypo = { ...ODO_1, odometer_km: 842500 };
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [firstTypo], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "40", cost: "57" });
    await typeOdometer(user, "84610");
    await addFillUp(user);

    expect(await screen.findByRole("alert")).toHaveTextContent(/previous reading of 842,500 km/);
    await user.click(screen.getByRole("button", { name: "Save anyway" }));
    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(calls.inserts[0]).toMatchObject({ odometer_km: 84610 });
  });

  it("lets the user carry on with correct readings after a saved typo", async () => {
    const user = userEvent.setup();
    const typo = { id: "odo-3", filled_at: "2026-10-15", liters: "30", cost_amount: "40", cost_currency: "USD", created_at: "2026-10-15T09:00:00Z", full_tank: true, odometer_km: 846100 };
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [typo, ODO_2, ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "30", cost: "40" });
    await typeOdometer(user, "84900"); // the real mileage, far below the typo

    expect(screen.getByText("+290 km since your last reading (84,610 km).")).toBeInTheDocument();
    await addFillUp(user);
    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(calls.inserts[0]).toMatchObject({ odometer_km: 84900 });
  });

  it("shows the distance since the last reading as you type, so a typo stands out", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "40" });
    await typeOdometer(user, "84610");

    expect(screen.getByText("+360 km since your last reading (84,250 km).")).toBeInTheDocument();
  });

  it("warns (without blocking) when the distance is unrealistic for the liters typed", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "40", cost: "57" });
    await typeOdometer(user, "846100"); // an extra digit

    expect(screen.getByText(/doesn't look like a realistic distance/)).toBeInTheDocument();
    // A real but unlogged trip in between can look like this too, so it can still be saved.
    await addFillUp(user);
    await waitFor(() => expect(calls.inserts).toHaveLength(1));
  });

  it("won't save a reading while the car's fill-ups are still loading (nothing to check it against)", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ logsByCar: { "car-1": new Promise(() => {}) } });

    renderPage();
    await screen.findByText("Loading fill-ups...");
    await fillForm(user, { liters: "40", cost: "57" });
    await typeOdometer(user, "84610");
    await addFillUp(user);

    expect(await screen.findByRole("alert")).toHaveTextContent("Still loading this car's fill-ups.");
    expect(calls.inserts).toEqual([]);
  });

  it("never mixes two cars' readings: validation, km/L and the average are per car", async () => {
    const user = userEvent.setup();
    const CAR_2_ODO_1 = { id: "c2-1", filled_at: "2026-10-01", liters: "30", cost_amount: "40", cost_currency: "USD", created_at: "2026-10-01T09:00:00Z", full_tank: true, odometer_km: 10000 };
    const CAR_2_ODO_2 = { id: "c2-2", filled_at: "2026-10-09", liters: "30", cost_amount: "40", cost_currency: "USD", created_at: "2026-10-09T09:00:00Z", full_tank: true, odometer_km: 10450 };
    const calls = mockDatabase({
      cars: [RATED_CAR, { ...CAR_2, fuel_efficiency: 15 }],
      logsByCar: {
        "car-1": { data: [ODO_2, ODO_1], error: null },
        "car-2": { data: [CAR_2_ODO_2, CAR_2_ODO_1], error: null },
      },
    });

    renderPage();
    await screen.findByRole("table");
    expect(averageBlock()).toHaveTextContent("9.0 km/L (rated: 12.0 km/L)");

    await user.selectOptions(screen.getByLabelText("Car"), "car-2");
    await waitFor(() => expect(odometerCells()).toEqual([["10,450 km", "15.0"], ["10,000 km", "-"]]));
    // 450 km / 30 L = 15.0, and the rated figure is car 2's own.
    expect(averageBlock()).toHaveTextContent("15.0 km/L (rated: 15.0 km/L)");

    // 10,900 km is fine for car 2 even though it is far below car 1's 84,610 km.
    await fillForm(user, { liters: "30", cost: "40" });
    await typeOdometer(user, "10900");
    expect(screen.getByText("+450 km since your last reading (10,450 km).")).toBeInTheDocument();
    await addFillUp(user);
    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(calls.inserts[0]).toMatchObject({ car_id: "car-2", odometer_km: 10900 });
  });
});

describe("FuelLogPage — camera scans (Step 2)", () => {
  function scanFile(name = "pump.jpg") {
    return new File(["x"], name, { type: "image/jpeg" });
  }

  it("fills Liters, Cost and currency from a readable pump scan, leaving the form for review", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });
    apiFetch.mockImplementation((path) =>
      path === "/fuel-log/scan-pump"
        ? Promise.resolve({ readable: true, liters: 19.6, total_price: 2_940_000, currency: "LBP" })
        : Promise.resolve(FUEL_PRICES_REPLY),
    );

    renderPage();
    await screen.findByLabelText("Liters *");

    await user.upload(document.getElementById("scanPumpFile"), scanFile());

    await waitFor(() => expect(screen.getByLabelText("Liters *")).toHaveValue(19.6));
    expect(screen.getByLabelText("Cost *")).toHaveValue(2_940_000);
    expect(screen.getByLabelText("Currency of the cost")).toHaveValue("LBP");
    // Never auto-saved: the user still has to submit it themselves.
    expect(screen.queryByText("Fill-up logged.")).not.toBeInTheDocument();
  });

  it("does not overwrite a Liters/Cost value the user already typed", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });
    apiFetch.mockImplementation((path) =>
      path === "/fuel-log/scan-pump"
        ? Promise.resolve({ readable: true, liters: 19.6, total_price: 30, currency: "USD" })
        : Promise.resolve(FUEL_PRICES_REPLY),
    );

    renderPage();
    await screen.findByLabelText("Liters *");
    await fillForm(user, { liters: "40" });

    await user.upload(document.getElementById("scanPumpFile"), scanFile());

    await waitFor(() => expect(screen.getByLabelText("Cost *")).toHaveValue(30));
    expect(screen.getByLabelText("Liters *")).toHaveValue(40); // untouched
  });

  it("shows a message and changes nothing when the pump photo isn't readable", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });
    apiFetch.mockImplementation((path) =>
      path === "/fuel-log/scan-pump"
        ? Promise.resolve({ readable: false, liters: null, total_price: null, currency: null })
        : Promise.resolve(FUEL_PRICES_REPLY),
    );

    renderPage();
    await screen.findByLabelText("Liters *");
    await user.upload(document.getElementById("scanPumpFile"), scanFile());

    expect(await screen.findByText(/Couldn't read that as a pump display/)).toBeInTheDocument();
    expect(screen.getByLabelText("Liters *")).toHaveValue(null);
  });

  it("fills Odometer from a readable scan, but never overwrites an already-typed reading", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });
    apiFetch.mockImplementation((path) =>
      path === "/fuel-log/scan-odometer"
        ? Promise.resolve({ readable: true, odometer_km: 84610 })
        : Promise.resolve(FUEL_PRICES_REPLY),
    );

    renderPage();
    await screen.findByLabelText("Liters *");
    await user.upload(document.getElementById("scanOdometerFile"), scanFile("odo.jpg"));

    await waitFor(() => expect(screen.getByLabelText("Odometer (km)")).toHaveValue("84,610"));
  });

  it("surfaces a capped/503 scan error from the backend as plain text", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });
    apiFetch.mockImplementation((path) =>
      path === "/fuel-log/scan-pump"
        ? Promise.reject(new Error("You've reached today's limit of 20 for this feature. It resets at midnight Beirut time."))
        : Promise.resolve(FUEL_PRICES_REPLY),
    );

    renderPage();
    await screen.findByLabelText("Liters *");
    await user.upload(document.getElementById("scanPumpFile"), scanFile());

    expect(await screen.findByText(/reached today's limit of 20/)).toBeInTheDocument();
  });

  it("uploads the browser-resized JPEG (photo.jpg), not the original file", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });
    apiFetch.mockImplementation((path) =>
      path === "/fuel-log/scan-odometer" ? Promise.resolve({ readable: true, odometer_km: 84610 }) : Promise.resolve(FUEL_PRICES_REPLY),
    );

    renderPage();
    await screen.findByLabelText("Liters *");
    await user.upload(document.getElementById("scanOdometerFile"), new File([new Uint8Array(9_000_000)], "IMG_8000.jpg", { type: "image/jpeg" }));

    await waitFor(() => expect(screen.getByLabelText("Odometer (km)")).toHaveValue("84,610"));
    const scanCall = apiFetch.mock.calls.find(([path]) => path === "/fuel-log/scan-odometer");
    const sent = scanCall[1].body.get("file");
    expect(sent.name).toBe("photo.jpg");
    expect(sent.size).toBe(100); // the 9 MB original never leaves the phone
  });

  it("accepts a HEIC photo and a large one (they are re-encoded), but refuses a non-image", async () => {
    const user = userEvent.setup({ applyAccept: false });
    mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });
    apiFetch.mockImplementation((path) =>
      path === "/fuel-log/scan-pump" ? Promise.resolve({ readable: true, liters: 20, total_price: 30, currency: "USD" }) : Promise.resolve(FUEL_PRICES_REPLY),
    );

    renderPage();
    await screen.findByLabelText("Liters *");
    await user.upload(document.getElementById("scanPumpFile"), new File([new Uint8Array(12_000_000)], "p.heic", { type: "image/heic" }));
    await waitFor(() => expect(screen.getByLabelText("Liters *")).toHaveValue(20));

    await user.upload(document.getElementById("scanOdometerFile"), new File(["x"], "doc.pdf", { type: "application/pdf" }));
    expect(await screen.findByText(/Please choose a photo/)).toBeInTheDocument();
    expect(apiFetch.mock.calls.some(([path]) => path === "/fuel-log/scan-odometer")).toBe(false);
  });

  it("shows the privacy notice exactly once, word for word, above both scan cards and linked from both scan inputs", async () => {
    mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });
    renderPage();
    await screen.findByLabelText("Liters *");

    const notices = screen.getAllByText(/sent to Google's Gemini API/);
    expect(notices).toHaveLength(1);
    expect(notices[0].textContent).toBe(GEMINI_PRIVACY_NOTICE);
    // Above both cards in document order.
    const pumpCard = screen.getByText("Scan the Pump").closest(".scan-card");
    const odometerCard = screen.getByText("Scan the Odometer").closest(".scan-card");
    expect(notices[0].compareDocumentPosition(pumpCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(notices[0].compareDocumentPosition(odometerCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const id of ["scanPumpFile", "scanOdometerFile"]) {
      expect(document.getElementById(id)).toHaveAccessibleDescription(GEMINI_PRIVACY_NOTICE);
    }
  });
});

describe("FuelLogPage — price history controls (accessible names)", () => {
  it("names each period button starting with its visible text (WCAG 2.5.3) and names the chart group", async () => {
    const user = userEvent.setup();
    const history = [{ date: "2026-09-10", lbp_per_liter: 140_000, source: "s" }, { date: "2026-09-20", lbp_per_liter: 150_000, source: "s" }];
    apiFetch.mockResolvedValue({ ...FUEL_PRICES_REPLY, history: { "95_octane": history, "98_octane": history, diesel: history } });
    mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });

    renderPage();
    await user.click(await screen.findByText("Price history"));

    const group = screen.getByRole("group", { name: "Price history period" });
    for (const [visible, name] of [["1M", "1M, 1 month"], ["3M", "3M, 3 months"], ["6M", "6M, 6 months"], ["1Y", "1Y, 1 year"]]) {
      const button = within(group).getByRole("button", { name });
      expect(button).toHaveTextContent(visible);
      expect(button.getAttribute("aria-label").startsWith(visible)).toBe(true);
    }
    expect(screen.getByRole("group", { name: /prices per 20 liters in/ })).toBeInTheDocument();
  });
});

describe("FuelLogPage — fuel insights", () => {
  // Five full tanks a week apart: 4 intervals of 200 km on 20 L each = 10.0 km/L over 800 km (Trip Planner's floors).
  const full = (id, filled_at, odometer_km) => ({
    id, filled_at, odometer_km, liters: "20", cost_amount: "30", cost_currency: "USD", full_tank: true, created_at: `${filled_at}T09:00:00Z`,
  });
  const MEASURED = [full("f4", "2026-09-22", 10600), full("f3", "2026-09-15", 10400), full("f2", "2026-09-08", 10200), full("f1", "2026-09-01", 10000), full("f0", "2026-08-25", 9800)];

  it("compares real and rated consumption, and gives range, cost per km and a monthly estimate", async () => {
    mockDatabase({
      cars: [{ ...CAR_1, fuel_type: "Gasoline", fuel_efficiency: 12, fuel_tank_capacity_liters: 50 }],
      logsByCar: { "car-1": { data: MEASURED, error: null } },
    });

    renderPage();
    expect(await screen.findByText(/You use 10.0 L\/100 km against the rated 8.3 L\/100 km, 20% more fuel/)).toBeInTheDocument();
    expect(screen.getByText("Full-tank range: about 500 km.")).toBeInTheDocument();
    // 150,000 LBP/L at 10 km/L.
    expect(screen.getByText(/Fuel cost per km at this week's price/).textContent).toMatch(/15,000 LBP\/km/);
    // The $120 bought after 25 Aug, over the 28 days to 22 Sep, scaled to 30 days.
    expect(screen.getByText(/Estimated monthly fuel cost/).textContent).toMatch(/\$128\.57.*from 5 fill-ups over 28 days/);
  });

  it("holds the derived figures back until the real average meets Trip Planner's floors", async () => {
    mockDatabase({
      cars: [{ ...CAR_1, fuel_type: "Gasoline", fuel_efficiency: 12, fuel_tank_capacity_liters: 50 }],
      logsByCar: { "car-1": { data: MEASURED.slice(2), error: null } },
    });

    renderPage();
    await screen.findByText(/Your real average/);
    expect(screen.queryByText(/L\/100 km against the rated/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Full-tank range/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Fuel cost per km/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Estimated monthly fuel cost/)).not.toBeInTheDocument();
  });
});

describe("FuelLogPage — fill-up panel", () => {
  const panel = () => document.querySelector("dialog.fuel-panel");

  it("starts closed and opens from 'Log a fill-up' with the date focused", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_B], error: null } } });

    renderPage();
    await screen.findByRole("table");
    expect(panel().open).toBe(false);

    await user.click(screen.getByRole("button", { name: "Log a fill-up" }));
    expect(panel().open).toBe(true);
    expect(screen.getByLabelText("Date *")).toHaveFocus();
  });

  it("closes after a fill-up is added and says so on the page", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });

    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add your first fill-up" }));
    expect(panel().open).toBe(true);
    expect(screen.getByLabelText("Liters *")).toHaveFocus();
    await fillForm(user, { liters: "20", cost: "30" });
    await addFillUp(user);

    expect(await screen.findByText("Fill-up added.")).toBeInTheDocument();
    expect(panel().open).toBe(false);
  });

  it("lets Escape close the panel, but not while a save is in flight (its error must stay visible)", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });
    const held = holdInserts(calls);
    const escape = () => {
      const event = new Event("cancel", { cancelable: true });
      panel().dispatchEvent(event);
      return event.defaultPrevented;
    };

    renderPage();
    await user.click(await screen.findByRole("button", { name: "Log a fill-up" }));
    expect(escape()).toBe(false);

    await fillForm(user, { liters: "20", cost: "30" });
    await addFillUp(user);
    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(escape()).toBe(true);

    await act(async () => held.finish());
    expect(await screen.findByText("Fill-up added.")).toBeInTheDocument();
  });

  it("opens with a fill-up's values for Edit, and Close drops the edit and restores the unfinished new entry", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_B], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await fillForm(user, { liters: "12" });
    await user.click(screen.getByRole("button", { name: /^Edit the fill-up of/ }));
    expect(panel().open).toBe(true);
    expect(screen.getByLabelText("Liters *")).toHaveValue(19.6);

    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(panel().open).toBe(false);
    expect(screen.getByLabelText("Liters *")).toHaveValue(12);
    expect(screen.getByRole("button", { name: "Add Fill-Up" })).toBeInTheDocument();
  });
});

describe("FuelLogPage — smart fill-up calculation", () => {
  const WITH_HISTORY = {
    ...FUEL_PRICES_REPLY,
    history: { "95_octane": [{ date: "2026-09-29", lbp_per_liter: 150_000, source: "IPT" }] },
  };

  it("offers the cost for the liters typed at the published price, and fills it in only when asked", async () => {
    const user = userEvent.setup();
    apiFetch.mockResolvedValue(WITH_HISTORY);
    mockDatabase({ cars: [{ ...CAR_1, fuel_type: "Gasoline" }], logsByCar: { "car-1": { data: [], error: null } } });

    renderPage();
    await screen.findByLabelText("Liters *");
    await user.selectOptions(screen.getByLabelText("Currency of the cost"), "LBP");
    await fillForm(user, { liters: "20" });

    expect(await screen.findByText(/At the published Gasoline 95 price for 29 Sep 2026/)).toBeInTheDocument();
    expect(screen.getByLabelText("Cost *")).toHaveValue(null);
    await user.click(screen.getByRole("button", { name: "Fill in cost" }));
    expect(screen.getByLabelText("Cost *")).toHaveValue(3_000_000);
    expect(screen.queryByRole("button", { name: "Fill in cost" })).not.toBeInTheDocument();
  });

  it("offers nothing without a published price for the fill-up's date", async () => {
    const user = userEvent.setup();
    mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });

    renderPage();
    await screen.findByLabelText("Liters *");
    await fillForm(user, { liters: "20" });

    expect(screen.queryByText(/At the published/)).not.toBeInTheDocument();
  });
});

describe("FuelLogPage — price-per-liter and tank-capacity warnings (Step 2)", () => {
  it("warns when the price per liter is far from today's fuel price, and 'Save anyway' submits it as typed", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });

    renderPage();
    await screen.findByLabelText("Liters *");
    // 20 L for $300 is far above today's mocked 150,000 LBP/L price.
    await fillForm(user, { liters: "20", cost: "300" });
    await addFillUp(user);

    expect(await screen.findByText(/far from today's fuel price/)).toBeInTheDocument();
    expect(calls.inserts).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Save anyway" }));
    await user.click(await screen.findByRole("button", { name: "Save without odometer" }));
    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(calls.inserts[0]).toMatchObject({ liters: 20, cost_amount: 300 });
  });

  it("warns when liters exceed the car's tank capacity, naming it", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({
      cars: [{ ...CAR_1, fuel_tank_capacity_liters: 60 }],
      logsByCar: { "car-1": { data: [], error: null } },
    });

    renderPage();
    await screen.findByLabelText("Liters *");
    // 65 L at a normal price (so the price warning doesn't also fire).
    await fillForm(user, { liters: "65", cost: "9750000" });
    await user.selectOptions(screen.getByLabelText("Currency of the cost"), "LBP");
    await addFillUp(user);

    expect(await screen.findByText(/more than your car's tank capacity \(60 L\)/)).toBeInTheDocument();
    expect(calls.inserts).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Save anyway" }));
    await user.click(await screen.findByRole("button", { name: "Save without odometer" }));
    await waitFor(() => expect(calls.inserts).toHaveLength(1));
  });

  it("never sends the user back to a warning already confirmed: price, then tank, then it saves", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({
      cars: [{ ...CAR_1, fuel_tank_capacity_liters: 60 }],
      logsByCar: { "car-1": { data: [], error: null } },
    });

    renderPage();
    await screen.findByLabelText("Liters *");
    // Over the tank AND far from today's price, so both warnings fire in turn.
    await fillForm(user, { liters: "65", cost: "300" });
    await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));
    expect(await screen.findByText(/far from today's fuel price/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save anyway" }));
    expect(await screen.findByText(/tank capacity \(60 L\)/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save anyway" }));
    expect(screen.queryByText(/far from today's fuel price/)).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Save without odometer" }));
    await waitFor(() => expect(calls.inserts).toHaveLength(1));
  });

  it("asks before saving a fill-up that matches one already logged, and saves it after 'Save anyway'", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ROW_B], error: null } } });

    renderPage();
    await screen.findByRole("table");
    fireEvent.change(screen.getByLabelText("Date *"), { target: { value: ROW_B.filled_at } });
    await fillForm(user, { liters: "19.6", cost: "30" });
    await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));

    expect(await screen.findByText(/Already logged\?/)).toBeInTheDocument();
    expect(calls.inserts).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Save anyway" }));
    await user.click(await screen.findByRole("button", { name: "Save without odometer" }));
    await waitFor(() => expect(calls.inserts).toHaveLength(1));
  });

  it("says nothing for a normal fill-up within the tank and close to today's price", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({
      cars: [{ ...CAR_1, fuel_tank_capacity_liters: 60 }],
      logsByCar: { "car-1": { data: [], error: null } },
    });

    renderPage();
    await screen.findByLabelText("Liters *");
    // 45 L at 150,000 LBP/L = 6,750,000 LBP, exactly today's mocked price.
    await fillForm(user, { liters: "45", cost: "6750000" });
    await user.selectOptions(screen.getByLabelText("Currency of the cost"), "LBP");
    await addFillUp(user);

    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(screen.queryByText(/far from today's fuel price/)).not.toBeInTheDocument();
    expect(screen.queryByText(/tank capacity/)).not.toBeInTheDocument();
  });
});

describe("FuelLogPage — skip-the-odometer prompt (dashboard fix)", () => {
  const PROMPT = "Skip the odometer? Fuel economy and service reminders need it.";

  async function fillAndSave(user, { odometer } = {}) {
    await fillForm(user, { liters: "20", cost: "30" });
    if (odometer) await user.type(screen.getByLabelText("Odometer (km)"), odometer);
    await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));
  }

  it("saves straight away, with no prompt, when a reading is given", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await fillAndSave(user, { odometer: "84610" });

    await screen.findByRole("status");
    expect(calls.inserts).toHaveLength(1);
    expect(calls.inserts[0]).toMatchObject({ odometer_km: 84610 });
    expect(screen.queryByText(PROMPT)).not.toBeInTheDocument();
  });

  it("asks before saving a fill-up that has no reading, and saves nothing yet", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await fillAndSave(user);

    expect(await screen.findByText(PROMPT)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save without odometer" })).toBeInTheDocument();
    expect(calls.inserts).toHaveLength(0);
  });

  it("saves without odometer_km once the skip is confirmed (the reading stays optional)", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await fillAndSave(user);
    await user.click(await screen.findByRole("button", { name: "Save without odometer" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Fill-up added.");
    expect(calls.inserts).toHaveLength(1);
    expect(calls.inserts[0]).not.toHaveProperty("odometer_km");
    expect(screen.queryByText(PROMPT)).not.toBeInTheDocument();
  });

  it("drops the prompt as soon as any field changes, and typing a reading then saves it", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();

    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await fillAndSave(user);
    await screen.findByText(PROMPT);

    await user.type(screen.getByLabelText("Odometer (km)"), "84610");
    expect(screen.queryByText(PROMPT)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));

    await screen.findByRole("status");
    expect(calls.inserts[0]).toMatchObject({ odometer_km: 84610 });
  });

  it("does not ask for an earlier warning again after the skip is confirmed (one save, no loop)", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });

    renderPage();
    await screen.findByLabelText("Liters *");
    await fillForm(user, { liters: "20", cost: "300" }); // far above today's mocked price
    await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));
    await user.click(await screen.findByRole("button", { name: "Save anyway" }));
    await user.click(await screen.findByRole("button", { name: "Save without odometer" }));

    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(screen.queryByText(/far from today's fuel price/)).not.toBeInTheDocument();
  });

  describe("scrolling the prompt into view", () => {
    // jsdom has no scrollIntoView: give elements one for these tests, and remove it after.
    const scroll = vi.fn();
    beforeEach(() => {
      scroll.mockClear();
      Element.prototype.scrollIntoView = scroll;
    });
    afterEach(() => {
      delete Element.prototype.scrollIntoView;
    });

    it("scrolls the prompt itself into view when it appears (the submit button is below the field)", async () => {
      const user = userEvent.setup();
      mockDatabase();

      renderPage();
      await screen.findByText("No fill-ups logged yet");
      await fillAndSave(user);
      await screen.findByText(PROMPT);

      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll.mock.contexts[0]).toBe(screen.getByText(PROMPT).closest(".fuel-log-order-warning"));
      expect(scroll).toHaveBeenCalledWith({ block: "center" });
    });

    it("does not scroll when there is no prompt (a reading was given)", async () => {
      const user = userEvent.setup();
      mockDatabase();

      renderPage();
      await screen.findByText("No fill-ups logged yet");
      await fillAndSave(user, { odometer: "84610" });
      await screen.findByRole("status");

      expect(scroll).not.toHaveBeenCalled();
    });

    it("does not scroll again when the prompt is only confirmed away", async () => {
      const user = userEvent.setup();
      mockDatabase();

      renderPage();
      await screen.findByText("No fill-ups logged yet");
      await fillAndSave(user);
      await user.click(await screen.findByRole("button", { name: "Save without odometer" }));
      await screen.findByRole("status");

      expect(scroll).toHaveBeenCalledTimes(1); // only when it appeared
    });

    it("scrolls the first field error into view when Add Fill-Up is tapped on an empty form", async () => {
      const user = userEvent.setup();
      mockDatabase();

      renderPage();
      await screen.findByText("No fill-ups logged yet");
      expect(scroll).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));
      await screen.findByText("Liters are required.");

      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll.mock.contexts[0]).toBe(screen.getByText("Liters are required."));
      expect(scroll).toHaveBeenCalledWith({ block: "center" });
    });

    it("scrolls a 'far from today's fuel price' warning into view when it appears", async () => {
      const user = userEvent.setup();
      mockDatabase({ logsByCar: { "car-1": { data: [], error: null } } });

      renderPage();
      await screen.findByLabelText("Liters *");
      await fillForm(user, { liters: "20", cost: "300" }); // far above today's mocked price
      await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));
      const warning = await screen.findByText(/far from today's fuel price/);

      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll.mock.contexts[0]).toBe(warning.closest(".fuel-log-order-warning"));
    });
  });

  it("says in the field's hint that fuel economy and service reminders need the reading", async () => {
    mockDatabase();

    renderPage();

    expect(await screen.findByText(/fuel economy and service reminders need it/)).toBeInTheDocument();
  });
});

describe("FuelLogPage — deleting a fill-up (PLAN-05)", () => {
  // Three odometer readings: 84,250 -> 84,610 km on 40 L (9.0 km/L), then -> 85,110 km on 50 L.
  // Together: 860 km / 90 L = 9.6 km/L; without the newest, the average falls back to 9.0.
  const RATED_CAR = { ...CAR_1, fuel_efficiency: 12 };
  beforeEach(() => vi.setSystemTime(new Date("2026-10-29T12:00:00")));
  const ODO_1 = { id: "odo-1", filled_at: "2026-10-01", liters: "35", cost_amount: "50", cost_currency: "USD", created_at: "2026-10-01T09:00:00Z", full_tank: true, odometer_km: 84250 };
  const ODO_2 = { id: "odo-2", filled_at: "2026-10-09", liters: "40", cost_amount: "57", cost_currency: "USD", created_at: "2026-10-09T09:00:00Z", full_tank: true, odometer_km: 84610 };
  const ODO_3 = { id: "odo-3", filled_at: "2026-10-20", liters: "50", cost_amount: "70", cost_currency: "USD", created_at: "2026-10-20T09:00:00Z", full_tank: true, odometer_km: 85110 };
  const LEGACY = { ...ROW_A, filled_at: "2026-10-02", odometer_km: null };

  /** The "Your real average" block under the chart (throws if it is not shown). */
  function averageBlock() {
    return screen.getByText(/Your real average/).closest(".fuel-log-real-average");
  }

  /** The first cell (the date) of each body row. */
  function rowDates() {
    return allCells().map((cells) => cells[0]);
  }

  it("deletes a fill-up after the user confirms, and the list and real km/L update without a reload (normal case)", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ cars: [RATED_CAR], logsByCar: { "car-1": { data: [ODO_3, ODO_2, ODO_1], error: null } } });

    renderPage();
    await screen.findByRole("table");
    expect(averageBlock()).toHaveTextContent("Your real average: 9.6 km/L");

    await user.click(screen.getByRole("button", { name: "Delete the fill-up of 20 Oct 2026" }));
    const confirm = screen.getByRole("alert");
    expect(confirm).toHaveTextContent("Delete this fill-up?");
    // Nothing is deleted until the user confirms.
    expect(calls.deletes).toEqual([]);
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));

    expect(await screen.findByText("Fill-up of 20 Oct 2026 deleted.")).toBeInTheDocument();
    // Scoped by id, and the deleted row is asked back so a refusal can be told apart from success.
    expect(calls.deletes).toEqual([{ column: "id", id: "odo-3", columns: "id" }]);
    expect(rowDates()).toEqual(["9 Oct 2026", "1 Oct 2026"]);
    expect(averageBlock()).toHaveTextContent("Your real average: 9.0 km/L");
    expect(odometerCells()).toEqual([["84,610 km", "9.0"], ["84,250 km", "-"]]);
    // Removed from the list held on screen; the log was not read again.
    expect(calls.logQueries).toHaveLength(1);
  });

  it("ignores the 2nd or later click of a quick run on the confirming Delete (a double click on the row's Delete), and accepts one click", async () => {
    const user = userEvent.setup();
    vi.setSystemTime(new Date("2026-09-29T12:00:00"));
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ROW_B, ROW_A], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await user.click(screen.getByRole("button", { name: "Delete the fill-up of 21 Sep 2026" }));
    const confirmDelete = within(screen.getByRole("alert")).getByRole("button", { name: "Delete" });

    fireEvent.click(confirmDelete, { detail: 2 });
    fireEvent.click(confirmDelete, { detail: 3 });
    expect(calls.deletes).toEqual([]);

    fireEvent.click(confirmDelete, { detail: 1 });
    await waitFor(() => expect(calls.deletes).toHaveLength(1));
  });

  it.each([["{Enter}"], [" "]])("still deletes once when the confirming Delete is activated from the keyboard (%j)", async (key) => {
    const user = userEvent.setup();
    vi.setSystemTime(new Date("2026-09-29T12:00:00"));
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ROW_B, ROW_A], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await user.click(screen.getByRole("button", { name: "Delete the fill-up of 21 Sep 2026" }));
    // Keep it (the safe choice) has focus, as before; Shift+Tab reaches the Delete before it.
    expect(screen.getByRole("button", { name: "Keep it" })).toHaveFocus();
    await user.tab({ shift: true });
    expect(within(screen.getByRole("alert")).getByRole("button", { name: "Delete" })).toHaveFocus();
    await user.keyboard(key);

    await waitFor(() => expect(calls.deletes).toHaveLength(1));
  });

  it("keeps the fill-up when the user chooses 'Keep it'", async () => {
    const user = userEvent.setup();
    vi.setSystemTime(new Date("2026-09-29T12:00:00"));
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ROW_B, ROW_A], error: null } } });

    renderPage();
    await screen.findByRole("table");
    await user.click(screen.getByRole("button", { name: "Delete the fill-up of 21 Sep 2026" }));
    await user.click(screen.getByRole("button", { name: "Keep it" }));

    expect(calls.deletes).toEqual([]);
    expect(rowDates()).toEqual(["21 Sep 2026", "1 Sep 2026"]);
    expect(screen.queryByText("Delete this fill-up?")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete the fill-up of 21 Sep 2026" })).toBeInTheDocument();
  });

  it.each([
    ["an error", { data: null, error: { code: "42501", message: "permission denied for table fuel_logs" } }, "You don't have permission to do that."],
    // Row-level security filters a refused delete: no error, but no row comes back either.
    ["no deleted row (filtered by row-level security)", { data: [], error: null }, "Could not delete this fill-up. Please try again."],
  ])("keeps the row and shows a plain message when the server refuses with %s (invalid case)", async (_label, reply, message) => {
    const user = userEvent.setup();
    vi.setSystemTime(new Date("2026-09-29T12:00:00"));
    const calls = mockDatabase({ logsByCar: { "car-1": { data: [ROW_B, ROW_A], error: null } }, deleteReply: () => reply });

    renderPage();
    await screen.findByRole("table");
    await user.click(screen.getByRole("button", { name: "Delete the fill-up of 21 Sep 2026" }));
    await user.click(within(screen.getByRole("alert")).getByRole("button", { name: "Delete" }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(calls.deletes).toHaveLength(1);
    expect(rowDates()).toEqual(["21 Sep 2026", "1 Sep 2026"]);
    expect(screen.queryByText(/deleted\.$/)).not.toBeInTheDocument();
    // The raw database text never reaches the screen.
    expect(screen.queryByText(/permission denied for table/)).not.toBeInTheDocument();
  });

  it("keeps keyboard focus in place: on 'Keep it' when the confirm opens, back on Delete after 'Keep it', on the message after a delete", async () => {
    const user = userEvent.setup();
    vi.setSystemTime(new Date("2026-09-29T12:00:00"));
    mockDatabase({ logsByCar: { "car-1": { data: [ROW_B, ROW_A], error: null } } });

    renderPage();
    await screen.findByRole("table");
    screen.getByRole("button", { name: "Delete the fill-up of 21 Sep 2026" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Keep it" })).toHaveFocus();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Delete the fill-up of 21 Sep 2026" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await user.click(within(screen.getByRole("alert")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Fill-up of 21 Sep 2026 deleted.")).toHaveFocus();
  });

  it("deleting the only odometer reading leaves no reading to check a new one against (edge case)", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ cars: [RATED_CAR], logsByCar: { "car-1": { data: [ODO_1, LEGACY], error: null } } });

    renderPage();
    await screen.findByRole("table");
    expect(odometerCells()).toEqual([["-", "-"], ["84,250 km", "-"]]);

    await user.click(screen.getByRole("button", { name: "Delete the fill-up of 1 Oct 2026" }));
    await user.click(within(screen.getByRole("alert")).getByRole("button", { name: "Delete" }));
    await screen.findByText("Fill-up of 1 Oct 2026 deleted.");

    expect(rowDates()).toEqual(["2 Oct 2026"]);
    expect(odometerCells()).toEqual([["-", "-"]]);
    expect(screen.queryByText(/Your real average/)).not.toBeInTheDocument();

    // A reading far below the deleted 84,250 km saves with no "lower than a previous reading" warning.
    await fillForm(user, { liters: "30", cost: "45" });
    await user.type(screen.getByLabelText("Odometer (km)"), "500");
    await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));

    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(calls.inserts[0]).toMatchObject({ odometer_km: 500 });
    expect(screen.queryByRole("button", { name: "Save anyway" })).not.toBeInTheDocument();
  });
});

describe("FuelLogPage — double tap guard (PLAN-07)", () => {
  /**
   * Fires the same event twice inside one act(), so React cannot re-render (and disable the button) in between.
   * @param {(target: Element) => void} fire - fireEvent.click or fireEvent.submit.
   * @param {Element} target - the button or form.
   * @returns {Promise<void>}
   */
  const twice = (fire, target) => act(async () => { fire(target); fire(target); });

  it("inserts once for two submits in one tick, and saves again after a validation stop, a failure and a success", async () => {
    const user = userEvent.setup();
    let replies = 0;
    const calls = mockDatabase({
      insertReply: (row) =>
        ++replies === 1
          ? { data: null, error: { code: "XX000", message: "boom" } }
          : { data: { id: `new-${replies}`, ...row, created_at: "2026-09-21T12:00:00Z" }, error: null },
    });
    renderPage();
    await screen.findByText("No fill-ups logged yet");
    const addButton = screen.getByRole("button", { name: "Add Fill-Up" });

    await user.click(addButton); // validation stop
    await fillForm(user, { liters: "20", cost: "30" });
    await user.type(screen.getByLabelText("Odometer (km)"), "84610");
    await twice(fireEvent.submit, addButton.closest("form")); // the one insert fails
    expect(calls.inserts).toHaveLength(1);

    await user.click(addButton);
    await screen.findByText("Fill-up added.");
    expect(calls.inserts).toHaveLength(2);

    // A different cost, so the duplicate check (a separate prompt) does not stop this save.
    await fillForm(user, { liters: "20", cost: "31" });
    await user.type(screen.getByLabelText("Odometer (km)"), "84900");
    await user.click(addButton);
    await waitFor(() => expect(calls.inserts).toHaveLength(3));
  });

  it("inserts once for two taps in one tick on a prompt's own save button", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();
    renderPage();
    await screen.findByText("No fill-ups logged yet");
    await fillForm(user, { liters: "20", cost: "30" });
    await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));

    await twice(fireEvent.click, await screen.findByRole("button", { name: "Save without odometer" }));

    expect(calls.inserts).toHaveLength(1);
  });

  it("deletes once for two taps on the confirm in one tick, shows no false refusal, and releases after a refusal and a success", async () => {
    const user = userEvent.setup();
    // 1st request: refused. Later: deleted. A repeat of an already deleted row comes back empty, as the server does.
    const gone = new Set();
    let requests = 0;
    const calls = mockDatabase({
      logsByCar: { "car-1": { data: [ROW_B, ROW_A], error: null } },
      deleteReply: (id) => {
        if (++requests === 1 || gone.has(id)) return { data: [], error: null };
        gone.add(id);
        return { data: [{ id }], error: null };
      },
    });
    renderPage();
    await screen.findByRole("table");
    /** The open confirm's Delete button. @returns {HTMLElement} */
    const confirmButton = () => within(screen.getByText(/Delete this fill-up\?/)).getByRole("button", { name: "Delete" });
    const refused = "Could not delete this fill-up. Please try again.";

    await user.click(screen.getByRole("button", { name: "Delete the fill-up of 21 Sep 2026" }));
    await user.click(confirmButton()); // refused
    await screen.findByText(refused);

    await twice(fireEvent.click, confirmButton());
    expect(calls.deletes).toHaveLength(2);
    expect(screen.getByText("Fill-up of 21 Sep 2026 deleted.")).toBeInTheDocument();
    expect(screen.queryByText(refused)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete the fill-up of 1 Sep 2026" }));
    await user.click(confirmButton());
    await screen.findByText("Fill-up of 1 Sep 2026 deleted.");
    expect(calls.deletes).toHaveLength(3);
  });
});

it("shows only the current month and lets the driver browse older fill-ups", async () => {
  const older = { ...ROW_A, filled_at: "2025-09-01" };
  mockDatabase({ logsByCar: { "car-1": { data: [older, ROW_B], error: null } } });
  renderPage();
  await screen.findByRole("table");
  expect(tableRows().map(row => row[0])).toEqual(["21 Sep 2026"]);
  fireEvent.change(screen.getByRole("combobox", { name: "History month" }), { target: { value: "2025-09" } });
  expect(tableRows().map(row => row[0])).toEqual(["1 Sep 2025"]);
});

it("keeps past rows hidden even when this month is empty", async () => {
  mockDatabase({ logsByCar: { "car-1": { data: [{ ...ROW_A, filled_at: "2026-08-01" }], error: null } } });
  renderPage();
  expect(await screen.findByText(/No fill-ups this month/)).toBeInTheDocument();
  expect(screen.queryByRole("table")).toBeNull();
});

it("saves only a confirmed full tank with an odometer and clears the checkbox", async () => {
  const user = userEvent.setup();
  const calls = mockDatabase();
  renderPage();
  const checkbox = await screen.findByRole("checkbox", { name: "Filled to full" });
  await user.click(checkbox);
  await fillForm(user, { liters: "20", cost: "30" });
  await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));
  expect(await screen.findByText(/Enter the odometer reading for a full tank/)).toBeInTheDocument();
  expect(calls.inserts).toHaveLength(0);
  await user.type(screen.getByLabelText("Odometer (km)"), "5000");
  await user.click(screen.getByRole("button", { name: "Add Fill-Up" }));
  await waitFor(() => expect(checkbox).not.toBeChecked());
  expect(calls.inserts[0]).toMatchObject({ full_tank: true, odometer_km: 5000 });
});

it("weights the monthly unit price by liters across both currencies", async () => {
  const other = { ...ROW_LBP, liters: "10", cost_amount: "897000" };
  mockDatabase({ logsByCar: { "car-1": { data: [ROW_A, other], error: null } } });
  renderPage();
  const summary = await screen.findByRole("region", { name: "Monthly fuel summary" });
  expect(summary).toHaveTextContent("40 L");
  expect(summary).toHaveTextContent("$55.00");
  expect(summary).toHaveTextContent("$1.38/L");
});
