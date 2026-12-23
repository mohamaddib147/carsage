// Tests for the Expenses screen (CAR-64): no car; the empty states (no expenses, no
// fill-ups, neither: a sentence, never NaN or a fake zero); adding (the categories incl.
// Fines, the exact row saved, a future date in Beirut and other invalid input refused,
// a failed save in plain words); this month's total with mixed USD/LBP entries and the
// real header USD | LBP switch flipping it; month boundaries around Beirut midnight on
// the last day of a month; no amount drawn outside <Price>; delete only after a
// confirmation; and two cars never mixing. Supabase is mocked; that another USER can't
// reach these rows is proven against the live project by backend/scripts/verify_rls.py.

import { readFileSync } from "node:fs";
import { act, render, screen, waitFor, within, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ExpensesPage from "./ExpensesPage.jsx";
import { AuthProvider } from "../auth/AuthContext.jsx";
import CurrencyToggle from "../components/CurrencyToggle.jsx";
import { CurrencyProvider } from "../currency/CurrencyContext.jsx";
import { addPhoto } from "../lib/recordPhotos.js";
import { scanPhoto } from "../lib/scanPhoto.js";
import { supabase } from "../lib/supabaseClient.js";

// The receipt scan sends a photo to the backend: mocked, so no network call happens.
vi.mock("../lib/scanPhoto.js", () => ({ scanPhoto: vi.fn() }));
import { priceText, unconvertedMoney } from "../test/priceText.js";

const USER = { id: "user-123", email: "driver@example.com" };
const CAR_1 = { id: "car-1", make: "Mercedes-Benz", model: "C230", year: 2005 };
const CAR_2 = { id: "car-2", make: "Toyota", model: "Corolla", year: 2020 };

// Receipts attach through lib/recordPhotos.js: addPhoto is mocked (no storage call).
vi.mock("../lib/recordPhotos.js", async (importOriginal) => ({ ...(await importOriginal()), addPhoto: vi.fn() }));
vi.mock("../lib/supabaseClient.js", () => ({
  supabase: {
    auth: {
      getSession: vi.fn(),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
    },
    from: vi.fn(),
  },
}));

const expense = (id, date, category, amount, currency = "USD", note = null) => ({
  id, spent_on: date, category, amount: String(amount), currency, note, created_at: `${date}T09:00:00Z`,
});
const fill = (id, date, amount, currency = "USD") => ({ id, filled_at: date, cost_amount: String(amount), cost_currency: currency });

/** Wires supabase.from() for cars, car_expenses (list/insert/delete) and fuel_logs (costs). */
function mockDatabase({ cars = [CAR_1], expensesByCar = {}, fuelByCar = {}, expensesError = null, writeError = null } = {}) {
  const calls = { expenseQueries: [], fuelQueries: [], inserts: [], deletes: [] };
  supabase.from.mockImplementation((table) => {
    if (table === "cars") {
      return { select: vi.fn(() => ({ eq: vi.fn(() => ({ order: vi.fn().mockResolvedValue({ data: cars, error: null }) })) })) };
    }
    if (table === "car_expenses") {
      return {
        select: vi.fn(() => ({
          eq: vi.fn((column, carId) => {
            calls.expenseQueries.push([column, carId]);
            const value = expensesByCar[carId];
            const data = typeof value === "function" ? value(calls.expenseQueries.length) : (value ?? []);
            return { order: vi.fn().mockResolvedValue(expensesError ? { data: null, error: expensesError } : { data, error: null }) };
          }),
        })),
        insert: vi.fn((row) => {
          calls.inserts.push(row);
          return {
            select: () => ({ single: () => Promise.resolve({ data: writeError ? null : { id: "exp-new" }, error: writeError }) }),
            then: (resolve, reject) => Promise.resolve({ error: writeError }).then(resolve, reject),
          };
        }),
        delete: vi.fn(() => ({
          eq: vi.fn((column, id) => {
            calls.deletes.push([column, id]);
            return Promise.resolve({ error: writeError });
          }),
        })),
      };
    }
    if (table === "fuel_logs") {
      return {
        select: vi.fn(() => ({
          eq: vi.fn((column, carId) => {
            calls.fuelQueries.push([column, carId]);
            return Promise.resolve({ data: fuelByCar[carId] ?? [], error: null });
          }),
        })),
      };
    }
    throw new Error(`unexpected table ${table}`);
  });
  return calls;
}

function renderPage() {
  window.localStorage.clear();
  return render(
    <MemoryRouter initialEntries={["/expenses"]}>
      <AuthProvider>
        <CurrencyProvider>
          <CurrencyToggle />
          <Routes>
            <Route path="/expenses" element={<ExpensesPage />} />
            <Route path="/cars/new" element={<p>Car onboarding placeholder</p>} />
          </Routes>
        </CurrencyProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
}

/** Pins "now" (only Date is faked; timers stay real for userEvent). */
function pinNow(iso) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

const monthSection = () => screen.getByRole("region", { name: /^Cost of ownership/ });

beforeEach(() => {
  vi.clearAllMocks();
  pinNow("2026-10-20T09:00:00Z"); // 20 Oct 2026, noon in Beirut
  supabase.auth.getSession.mockResolvedValue({ data: { session: { user: USER } } });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ExpensesPage — empty states", () => {
  it("asks for a car first when the user has none", async () => {
    mockDatabase({ cars: [] });
    renderPage();

    expect(await screen.findByRole("link", { name: "Add Your Car" })).toHaveAttribute("href", "/cars/new");
  });

  it("with neither expenses nor fill-ups: a sentence for the month and the history, never a $0.00 or NaN", async () => {
    mockDatabase();
    renderPage();

    expect(await screen.findByText(/Nothing logged for October 2026 yet/)).toBeInTheDocument();
    expect(screen.getByText("No expenses logged yet")).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00|NaN/)).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Monthly costs chart" })).not.toBeInTheDocument();
  });

  it("with fill-ups but no expenses: fuel counts toward the month, other costs say none", async () => {
    mockDatabase({ fuelByCar: { "car-1": [fill("f1", "2026-10-03", 30)] } });
    renderPage();

    await screen.findByText("Total this month");
    expect(within(monthSection()).getByText(priceText("$30.00 (2,691,000 LBP)"), { selector: ".costs-summary__value *" })).toBeInTheDocument();
    expect(within(monthSection()).getByText("No other costs this month")).toBeInTheDocument();
    expect(screen.getByText("No expenses logged yet")).toBeInTheDocument();
  });

  it("with expenses but no fill-ups: says no fill-ups were logged, without a fake fuel zero", async () => {
    mockDatabase({ expensesByCar: { "car-1": [expense("e1", "2026-10-05", "parking", 5)] } });
    renderPage();

    await screen.findByText("Total this month");
    expect(within(monthSection()).getByText("No fill-ups logged this month")).toBeInTheDocument();
  });

  it("shows a plain message, never the database's wording, if expenses can't be loaded", async () => {
    mockDatabase({ expensesError: { code: "XX000", message: 'relation "public.car_expenses" does not exist' } });
    renderPage();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load your expenses. Please try again.");
    expect(alert).not.toHaveTextContent(/relation|public\./);
  });
});

describe("ExpensesPage — scanning a receipt", () => {
  /** Renders the page and scans one photo that the backend answers with `reply`. */
  async function scan(reply) {
    const user = userEvent.setup();
    const calls = mockDatabase();
    if (reply instanceof Error) scanPhoto.mockRejectedValue(reply);
    else scanPhoto.mockResolvedValue(reply);
    renderPage();
    const photo = new File(["x"], "receipt.jpg", { type: "image/jpeg" });
    await user.upload(await screen.findByLabelText("Scan a receipt"), photo);
    return { user, calls };
  }

  it("fills the amount, currency and date for review, saves nothing and attaches nothing", async () => {
    const { user, calls } = await scan({ readable: true, amount: 3000000, currency: "LBP", date: "2026-10-05" });

    expect(await screen.findByText("Filled in the amount and date from your receipt. Check before you save.")).toBeInTheDocument();
    expect(scanPhoto).toHaveBeenCalledWith("/expenses/scan-receipt", expect.any(File), undefined);
    expect(screen.getByLabelText("Amount *")).toHaveValue(3000000);
    expect(screen.getByLabelText("Currency of the amount")).toHaveValue("LBP");
    expect(screen.getByLabelText("Date *")).toHaveValue("2026-10-05");
    expect(screen.queryByAltText(/^Receipt 1/)).not.toBeInTheDocument();
    expect(calls.inserts).toEqual([]);

    await user.selectOptions(screen.getByLabelText("Category *"), "repair");
    await user.click(screen.getByRole("button", { name: "Add Expense" }));
    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(calls.inserts[0]).toMatchObject({ amount: 3000000, currency: "LBP", spent_on: "2026-10-05", category: "repair" });
  });

  it("keeps what is in the form for a field that wasn't read, and names it", async () => {
    await scan({ readable: true, amount: 45, currency: null, date: null });

    expect(await screen.findByText("Filled in the amount from your receipt. Check before you save: the currency and the date couldn't be read.")).toBeInTheDocument();
    expect(screen.getByLabelText("Date *")).toHaveValue("2026-10-20");
    expect(screen.getByLabelText("Currency of the amount")).toHaveValue("USD");
  });

  it.each([
    [{ readable: false, amount: null, currency: null, date: null }],
    [{ readable: true, amount: null, currency: "USD", date: null }],
  ])("changes nothing when neither the amount nor the date was read (%j)", async (reply) => {
    await scan(reply);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't read an amount or a date in that photo.");
    expect(screen.getByLabelText("Amount *")).toHaveValue(null);
    expect(screen.getByLabelText("Currency of the amount")).toHaveValue("USD");
  });

  it("shows the backend's plain message when the scan fails (e.g. the daily limit)", async () => {
    await scan(new Error("You've reached today's limit of 20 for this feature."));
    expect(await screen.findByRole("alert")).toHaveTextContent("You've reached today's limit of 20 for this feature.");
  });
});

describe("ExpensesPage — adding an expense", () => {
  it("offers the fixed categories, including Fines and Other", async () => {
    mockDatabase();
    renderPage();

    const select = await screen.findByLabelText("Category *");
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Choose a category", "Repair", "Maintenance", "Insurance", "Registration / Inspection", "Parking", "Car wash", "Tolls", "Fines", "Other",
    ]);
  });

  it("saves one row with the caller's ids, the category KEY, the amount as typed and its currency", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({
      expensesByCar: { "car-1": (queryNumber) => (queryNumber === 1 ? [] : [expense("new", "2026-10-20", "fines", 50, "USD", "Speeding")]) },
    });
    renderPage();

    await user.selectOptions(await screen.findByLabelText("Category *"), "fines");
    await user.type(screen.getByLabelText("Amount *"), "50");
    await user.type(screen.getByLabelText("Note"), "Speeding");
    await user.click(screen.getByRole("button", { name: "Add Expense" }));

    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(calls.inserts[0]).toEqual({
      user_id: "user-123", car_id: "car-1", spent_on: "2026-10-20", category: "fines", amount: 50, currency: "USD", note: "Speeding",
    });
    // The message appears once the history already shows the new expense.
    expect(await screen.findByRole("status")).toHaveTextContent("Fines expense added.");
    expect(within(screen.getByRole("table")).getByText("Fines")).toBeInTheDocument();
  });

  describe("receipt photos on the Add form", () => {
    // clearAllMocks (above) keeps implementations, so reset the ones these tests set: addPhoto and storage.
    beforeEach(() => {
      addPhoto.mockReset();
    });
    afterEach(() => {
      delete supabase.storage;
    });

    const receipt = (name = "r.jpg") => new File([new Uint8Array(10)], name, { type: "image/jpeg" });
    /** The file input when `chosen` receipts are already picked. @param {number} chosen @returns {HTMLElement} */
    const receiptInput = (chosen = 0) =>
      screen.getByLabelText(`${chosen === 0 ? "Add a receipt" : "Add another receipt"} for this expense`, { selector: "input" });
    const fill = async (user) => {
      await user.selectOptions(await screen.findByLabelText("Category *"), "parking");
      await user.type(screen.getByLabelText("Amount *"), "5");
    };

    it("words the picker for receipts and this expense with 0, 1, 2 and 3 files", async () => {
      const user = userEvent.setup();
      mockDatabase();
      renderPage();
      await fill(user);

      expect(screen.getByText("Receipts (optional, up to 3)")).toBeInTheDocument();
      expect(screen.getByText("Kept in your private storage with this expense. Never sent to Google.")).toBeInTheDocument();
      for (const [chosen, button] of ["Add a receipt", "Add another receipt", "Add another receipt"].entries()) {
        expect(screen.getByText(button, { selector: "label" })).toBeInTheDocument();
        await user.upload(receiptInput(chosen), receipt(`${chosen}.jpg`));
        expect(screen.getByRole("img", { name: `Receipt ${chosen + 1} to attach to this expense` })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: `Remove receipt ${chosen + 1} for this expense` })).toBeInTheDocument();
      }
      expect(screen.queryByText(/^Add (a|another) receipt$/)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/^Add (a|another) receipt for /)).not.toBeInTheDocument();
      expect(screen.queryByText(/completion|Photos or receipt|Add (a|another) photo/)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/photo/i)).not.toBeInTheDocument();
    });

    it("offers photo choosing on the form and uploads nothing until Add Expense", async () => {
      const user = userEvent.setup();
      mockDatabase();
      renderPage();

      await fill(user);
      await user.upload(receiptInput(), receipt());
      expect(addPhoto).not.toHaveBeenCalled();
    });

    it("attaches the chosen photos to the new expense after it is saved", async () => {
      const user = userEvent.setup();
      mockDatabase();
      renderPage();

      await fill(user);
      await user.upload(receiptInput(0), receipt("a.jpg"));
      await user.upload(receiptInput(1), receipt("b.jpg"));
      await user.click(screen.getByRole("button", { name: "Add Expense" }));

      await waitFor(() => expect(addPhoto).toHaveBeenCalledTimes(2));
      expect(addPhoto.mock.calls[0][0]).toBe("receipt");
      expect(addPhoto.mock.calls[0][1]).toMatchObject({ userId: "user-123", parentId: "exp-new" });
      expect(await screen.findByRole("status")).toHaveTextContent("Parking expense added.");
    });

    it("keeps the expense saved and says so when a photo fails", async () => {
      const user = userEvent.setup();
      addPhoto.mockRejectedValueOnce(new Error("nope"));
      mockDatabase();
      renderPage();

      await fill(user);
      await user.upload(receiptInput(), receipt());
      await user.click(screen.getByRole("button", { name: "Add Expense" }));

      expect(await screen.findByRole("status")).toHaveTextContent("Saved, but 1 receipt couldn't be attached. You can add it from the list below.");
    });

    it.each([1, 2, 3])("attaches %i receipt photo(s), one addPhoto call each, to the saved expense", async (count) => {
      const user = userEvent.setup();
      addPhoto.mockResolvedValue({ id: "r", storage_path: "p.jpg" });
      mockDatabase();
      renderPage();

      await fill(user);
      for (let index = 0; index < count; index += 1) {
        await user.upload(receiptInput(index), receipt(`${index}.jpg`));
      }
      await user.click(screen.getByRole("button", { name: "Add Expense" }));

      await waitFor(() => expect(addPhoto).toHaveBeenCalledTimes(count));
      expect(addPhoto.mock.calls.every(([kind, args]) => kind === "receipt" && args.parentId === "exp-new")).toBe(true);
      expect(await screen.findByRole("status")).toHaveTextContent("Parking expense added.");
    });

    it("stops offering photos after the third, so a fourth is never attempted", async () => {
      const user = userEvent.setup();
      mockDatabase();
      renderPage();

      await fill(user);
      for (let index = 0; index < 3; index += 1) {
        await user.upload(receiptInput(index), receipt(`${index}.jpg`));
      }
      expect(screen.queryByLabelText(/^Add (a|another) receipt for /, { selector: "input" })).not.toBeInTheDocument();
    });

    it("says how many photos failed when only some are saved", async () => {
      const user = userEvent.setup();
      addPhoto.mockResolvedValueOnce({ id: "r1", storage_path: "1.jpg" }).mockRejectedValueOnce(new Error("x")).mockRejectedValueOnce(new Error("x"));
      mockDatabase();
      renderPage();

      await fill(user);
      for (let index = 0; index < 3; index += 1) {
        await user.upload(receiptInput(index), receipt(`${index}.jpg`));
      }
      await user.click(screen.getByRole("button", { name: "Add Expense" }));

      expect(await screen.findByRole("status")).toHaveTextContent("Saved, but 2 receipts couldn't be attached. You can add them from the list below.");
    });

    // The failure QA saw before the 3-receipt migration: the database refused receipt rows 2 and 3 (unique
    // violation, 23505). This runs the REAL addPhoto against a mocked database, so it proves the message
    // appears for a genuine refused insert, and that a photo whose row was refused never reaches storage.
    it("shows the 'Saved, but 2 receipts couldn't be attached' message when the database refuses rows 2 and 3", async () => {
      const user = userEvent.setup();
      const { addPhoto: realAddPhoto } = await vi.importActual("../lib/recordPhotos.js");
      addPhoto.mockImplementation((kind, args) => realAddPhoto(kind, { ...args, encode: async (file) => file }));
      const insert = vi.fn()
        .mockResolvedValueOnce({ error: null })
        .mockResolvedValue({ error: { code: "23505", message: "duplicate key value violates unique constraint" } });
      const upload = vi.fn().mockResolvedValue({ error: null });
      supabase.storage = { from: vi.fn(() => ({ upload })) };
      mockDatabase();
      const forTables = supabase.from.getMockImplementation();
      supabase.from.mockImplementation((table) => (table === "car_expense_receipts" ? { insert, delete: vi.fn() } : forTables(table)));
      renderPage();

      await fill(user);
      for (let index = 0; index < 3; index += 1) {
        await user.upload(receiptInput(index), receipt(`${index}.jpg`));
      }
      await user.click(screen.getByRole("button", { name: "Add Expense" }));

      expect(await screen.findByRole("status")).toHaveTextContent("Saved, but 2 receipts couldn't be attached. You can add them from the list below.");
      expect(insert).toHaveBeenCalledTimes(3);
      expect(upload).toHaveBeenCalledTimes(1);
    });
  });

  it("records the currency chosen in the form (LBP), not a converted amount", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();
    renderPage();

    await user.selectOptions(await screen.findByLabelText("Category *"), "parking");
    await user.type(screen.getByLabelText("Amount *"), "150000");
    await user.selectOptions(screen.getByLabelText("Currency of the amount"), "LBP");
    await user.click(screen.getByRole("button", { name: "Add Expense" }));

    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(calls.inserts[0]).toMatchObject({ amount: 150000, currency: "LBP", note: null });
  });

  it.each([
    ["a date in the future (tomorrow in Beirut)", { date: "2026-10-21", category: "parking", amount: "5" }, "The date can't be in the future."],
    ["no category", { date: "2026-10-20", category: "", amount: "5" }, "Choose a category."],
    ["amount 0", { date: "2026-10-20", category: "parking", amount: "0" }, "Amount must be a number greater than 0."],
    ["no amount", { date: "2026-10-20", category: "parking", amount: "" }, "Amount is required."],
  ])("refuses %s, without saving", async (_label, values, message) => {
    const user = userEvent.setup();
    const calls = mockDatabase();
    renderPage();

    await screen.findByLabelText("Category *");
    fireEvent.change(screen.getByLabelText("Date *"), { target: { value: values.date } });
    if (values.category) await user.selectOptions(screen.getByLabelText("Category *"), values.category);
    if (values.amount) await user.type(screen.getByLabelText("Amount *"), values.amount);
    await user.click(screen.getByRole("button", { name: "Add Expense" }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(calls.inserts).toEqual([]);
  });

  it("describes a failed save in plain words", async () => {
    const user = userEvent.setup();
    mockDatabase({ writeError: { code: "23514", message: 'violates check constraint "car_expenses_category_check"' } });
    renderPage();

    await user.selectOptions(await screen.findByLabelText("Category *"), "parking");
    await user.type(screen.getByLabelText("Amount *"), "5");
    await user.click(screen.getByRole("button", { name: "Add Expense" }));

    const alert = await screen.findByRole("alert");
    expect(alert).not.toHaveTextContent(/check constraint|car_expenses/);
  });
});

describe("ExpensesPage — this month's total, mixed currencies and the USD | LBP switch", () => {
  const MIXED = {
    // October: fuel $30 + 2,691,000 LBP ($30); other $5 + 448,500 LBP ($5) => $70.00 = 6,279,000 LBP.
    fuelByCar: { "car-1": [fill("f1", "2026-10-01", 30), fill("f2", "2026-10-15", 2_691_000, "LBP"), fill("f-sep", "2026-09-30", 99)] },
    expensesByCar: {
      "car-1": [
        expense("e1", "2026-10-05", "parking", 5),
        expense("e2", "2026-10-12", "insurance", 448_500, "LBP"),
        expense("e-nov", "2026-11-01", "repair", 777), // not this month (and not possible before Nov in real life)
      ],
    },
  };

  it("adds every amount converted from its own currency, and flips with the header switch", async () => {
    const user = userEvent.setup();
    mockDatabase(MIXED);
    renderPage();

    await screen.findByText("Total this month");
    const total = () => monthSection().querySelector(".costs-summary__value").textContent;
    expect(total()).toBe("$70.00 (6,279,000 LBP)");

    await user.click(screen.getByRole("button", { name: "LBP" }));
    expect(total()).toBe("6,279,000 LBP ($70.00)");

    await user.click(screen.getByRole("button", { name: "USD" }));
    expect(total()).toBe("$70.00 (6,279,000 LBP)");
  });

  it("splits fuel and other costs, and breaks other costs down by category", async () => {
    mockDatabase(MIXED);
    renderPage();

    await screen.findByText("Total this month");
    const split = monthSection().querySelector(".costs-summary__split").textContent;
    expect(split).toContain("Fuel$60.00 (5,382,000 LBP)");
    expect(split).toContain("Other costs$10.00 (897,000 LBP)");
    const breakdown = within(screen.getByRole("list", { name: "Other costs by category" })).getAllByRole("listitem").map((li) => li.textContent);
    expect(breakdown).toEqual(["Insurance$5.00 (448,500 LBP)", "Parking$5.00 (448,500 LBP)"]);
  });

  it("never draws an amount outside <Price> (so the switch changes them all)", async () => {
    mockDatabase(MIXED);
    renderPage();

    await screen.findByText("Total this month");
    expect(unconvertedMoney(document.body)).toEqual([]);
  });
});

describe("ExpensesPage — month boundaries (Beirut calendar month)", () => {
  const EDGE = {
    expensesByCar: { "car-1": [expense("oct31", "2026-10-31", "tolls", 3), expense("nov1", "2026-11-01", "tolls", 4)] },
  };

  // Beirut is UTC+2 on 31 Oct 2026: its clocks went back on Sunday 25 Oct.
  it("at 23:30 on 31 Oct in Beirut (21:30 UTC), the 31 Oct expense is this month's and 1 Nov isn't", async () => {
    pinNow("2026-10-31T21:30:00Z");
    mockDatabase(EDGE);
    renderPage();

    await screen.findByText("Total this month");
    expect(screen.getByRole("heading", { name: /^October 2026/ })).toBeInTheDocument();
    expect(monthSection().querySelector(".costs-summary__value").textContent).toBe("$3.00 (269,100 LBP)");
  });

  it("at 00:30 on 1 Nov in Beirut (still 31 Oct, 22:30 in UTC), it is already November", async () => {
    pinNow("2026-10-31T22:30:00Z");
    mockDatabase(EDGE);
    renderPage();

    await screen.findByText("Total this month");
    expect(screen.getByRole("heading", { name: /^November 2026/ })).toBeInTheDocument();
    expect(monthSection().querySelector(".costs-summary__value").textContent).toBe("$4.00 (358,800 LBP)");
  });
});

describe("ExpensesPage — delete", () => {
  it("only deletes after the confirmation; 'Keep it' does nothing", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ expensesByCar: { "car-1": [expense("e1", "2026-10-05", "parking", 5)] } });
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Delete the Parking expense of 5 Oct 2026" }));
    expect(calls.deletes).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Keep it" }));
    expect(calls.deletes).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Delete the Parking expense of 5 Oct 2026" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls.deletes).toEqual([["id", "e1"]]));
    expect(await screen.findByRole("status")).toHaveTextContent("Parking expense of 5 Oct 2026 deleted.");
  });

  it("ignores the 2nd or later click of a quick run on the confirming Delete (a double click on the row's Delete), and accepts one click", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ expensesByCar: { "car-1": [expense("e1", "2026-10-05", "parking", 5)] } });
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Delete the Parking expense of 5 Oct 2026" }));
    const confirmDelete = screen.getByRole("button", { name: "Delete" });
    fireEvent.click(confirmDelete, { detail: 2 });
    fireEvent.click(confirmDelete, { detail: 3 });
    expect(calls.deletes).toEqual([]);

    fireEvent.click(confirmDelete, { detail: 1 });
    await waitFor(() => expect(calls.deletes).toEqual([["id", "e1"]]));
  });

  it.each([["{Enter}"], [" "]])("still deletes once when the confirming Delete is activated from the keyboard (%j)", async (key) => {
    const user = userEvent.setup();
    const calls = mockDatabase({ expensesByCar: { "car-1": [expense("e1", "2026-10-05", "parking", 5)] } });
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Delete the Parking expense of 5 Oct 2026" }));
    screen.getByRole("button", { name: "Delete" }).focus();
    await user.keyboard(key);
    await waitFor(() => expect(calls.deletes).toEqual([["id", "e1"]]));
  });
});

describe("ExpensesPage — receipts (Step 3)", () => {
  it("each expense has a Receipts column with a closed control, so no receipt is fetched until it is opened", async () => {
    mockDatabase({ expensesByCar: { "car-1": [expense("e1", "2026-10-05", "parking", 5)] } });
    renderPage();

    const toggle = await screen.findByRole("button", { name: "Show receipts for the Parking expense of 5 Oct 2026" });
    expect(screen.getByRole("columnheader", { name: "Receipts" })).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(supabase.from).not.toHaveBeenCalledWith("car_expense_receipts");
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });
});

describe("ExpensesPage — several cars", () => {
  it("never mixes cars: each car's totals, history and queries are its own", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({
      cars: [CAR_1, CAR_2],
      expensesByCar: { "car-1": [expense("e1", "2026-10-05", "parking", 5)], "car-2": [expense("e2", "2026-10-06", "repair", 200)] },
      fuelByCar: { "car-1": [fill("f1", "2026-10-02", 40)], "car-2": [] },
    });
    renderPage();

    await screen.findByText("Total this month");
    expect(monthSection().querySelector(".costs-summary__value").textContent).toBe("$45.00 (4,036,500 LBP)");

    await user.selectOptions(screen.getByLabelText("Car"), "car-2");
    await waitFor(() => expect(monthSection().querySelector(".costs-summary__value")?.textContent).toBe("$200.00 (17,940,000 LBP)"));
    expect(within(monthSection()).getByText("No fill-ups logged this month")).toBeInTheDocument();
    expect(within(screen.getByRole("table")).queryByText("Parking")).not.toBeInTheDocument();
    expect(calls.expenseQueries).toEqual([["car_id", "car-1"], ["car_id", "car-2"]]);
    expect(calls.fuelQueries).toEqual([["car_id", "car-1"], ["car_id", "car-2"]]);
  });

  it("adds an expense to the SELECTED car", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ cars: [CAR_1, CAR_2] });
    renderPage();

    await user.selectOptions(await screen.findByLabelText("Car"), "car-2");
    await user.selectOptions(screen.getByLabelText("Category *"), "tolls");
    await user.type(screen.getByLabelText("Amount *"), "2");
    await user.click(screen.getByRole("button", { name: "Add Expense" }));

    await waitFor(() => expect(calls.inserts).toHaveLength(1));
    expect(calls.inserts[0]).toMatchObject({ car_id: "car-2", user_id: "user-123" });
  });
});

// CAR-83: each expense category has an icon beside its name in the add form, the history table and the
// category breakdown. The word is always drawn too, and the icon is decorative (aria-hidden), so the
// label stays the accessible name. Keys, labels and the rows saved are unchanged (tested above).
describe("ExpensesPage — category icons (CAR-83)", () => {
  const CATEGORY_KEYS = ["repair", "maintenance", "insurance", "registration", "parking", "car_wash", "tolls", "fines", "other"];
  const LABELS = ["Repair", "Maintenance", "Insurance", "Registration / Inspection", "Parking", "Car wash", "Tolls", "Fines", "Other"];
  const ALL_NINE = {
    expensesByCar: { "car-1": CATEGORY_KEYS.map((key, index) => expense(`e${index}`, "2026-10-10", key, 5)) },
  };

  it("shows no icon before a category is chosen, then the chosen one's, hidden from assistive technology", async () => {
    const user = userEvent.setup();
    mockDatabase();
    renderPage();

    const select = await screen.findByLabelText("Category *");
    expect(document.querySelector(".category-select__icon")).toBeNull();

    await user.selectOptions(select, "tolls");
    const icon = document.querySelector(".category-select__icon");
    expect(icon.tagName.toLowerCase()).toBe("svg");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    // The select is still named by its label and still reads as the same words.
    expect(screen.getByLabelText("Category *")).toHaveDisplayValue("Tolls");

    await user.selectOptions(select, "");
    expect(document.querySelector(".category-select__icon")).toBeNull();
  });

  it("gives every category its own icon, so none is told apart by colour or by a shared shape", async () => {
    const user = userEvent.setup();
    mockDatabase();
    renderPage();

    const select = await screen.findByLabelText("Category *");
    const shapes = [];
    for (const key of CATEGORY_KEYS) {
      await user.selectOptions(select, key);
      shapes.push(document.querySelector(".category-select__icon").innerHTML);
    }
    expect(shapes.every((shape) => shape.length > 0)).toBe(true);
    expect(new Set(shapes).size).toBe(CATEGORY_KEYS.length);
  });

  it("history table: every row shows its icon (decorative) and its name, and the cell reads as the name alone", async () => {
    mockDatabase(ALL_NINE);
    renderPage();

    const table = await screen.findByRole("table");
    const cells = within(table).getAllByRole("row").slice(1).map((row) => row.querySelector(".category-name"));
    expect(cells.map((cell) => cell.textContent).sort()).toEqual([...LABELS].sort());
    for (const cell of cells) {
      const icon = cell.querySelector("svg");
      expect(icon).toHaveAttribute("aria-hidden", "true");
      expect(icon).toHaveAttribute("width", "16");
    }
  });

  it("breakdown: each category line shows its icon and name, and the line's text is unchanged", async () => {
    mockDatabase({
      expensesByCar: { "car-1": [expense("e1", "2026-10-05", "parking", 5), expense("e2", "2026-10-12", "insurance", 4)] },
    });
    renderPage();

    await screen.findByText("Total this month");
    const rows = within(screen.getByRole("list", { name: "Other costs by category" })).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.querySelector(".category-name svg")).toHaveAttribute("aria-hidden", "true");
    expect(rows.map((row) => row.textContent)).toEqual(["Parking$5.00 (448,500 LBP)", "Insurance$4.00 (358,800 LBP)"]);
  });

  it("a category outside the fixed list keeps its own text and gets the generic tag icon (never hidden)", async () => {
    mockDatabase({ expensesByCar: { "car-1": [expense("e1", "2026-10-05", "legacy_thing", 5)] } });
    renderPage();

    const table = await screen.findByRole("table");
    const name = within(table).getAllByRole("row")[1].querySelector(".category-name");
    expect(name.textContent).toBe("legacy_thing");
    expect(name.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  // A stored key is data: one that is also a property name of every object ("constructor") must not pick up an inherited function.
  it.each(["constructor", "toString", "__proto__"])("a stored category named %s shows as text with the generic tag icon, and the page still renders", async (key) => {
    mockDatabase({ expensesByCar: { "car-1": [expense("e1", "2026-10-05", key, 5)] } });
    renderPage();

    const table = await screen.findByRole("table");
    const name = within(table).getAllByRole("row")[1].querySelector(".category-name");
    expect(name.textContent).toBe(key);
    expect(name.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  // jsdom cannot draw the chart's legend, so the icon each series gets is tied to the chart's series names on the source:
  // renaming a <Bar name="..."> without renaming its LEGEND_ICONS key would drop the icon and fail nothing else.
  it("every chart series name has a legend icon", () => {
    const source = readFileSync("src/pages/ExpensesPage.jsx", "utf8");
    const seriesNames = [...source.matchAll(/<Bar [^>]*\bname=\{t\("([^"]+)"\)\}/g)].map((match) => match[1]);
    const iconKeys = /const LEGEND_ICONS = \{([^}]*)\}/.exec(source)[1];
    expect(seriesNames).toEqual(["Fuel", "Other costs"]);
    for (const name of seriesNames) expect(iconKeys).toMatch(new RegExp(`\\[t\\("${name}"\\)\\]:`));
  });

  // jsdom applies no stylesheet, so the layout rules that keep the select from changing width are checked on the CSS text.
  it("the select keeps its icon room whether or not a category is chosen (no shift when one is picked)", () => {
    const css = readFileSync("src/index.css", "utf8");
    expect(css).toMatch(/\.category-select select \{\s*padding-inline-start: calc\(var\(--spacing-unit\) \* 4\.5\);/);
    expect(css).toMatch(/\.category-select__icon \{[^}]*position: absolute;[^}]*pointer-events: none;/);
    expect(css).toMatch(/\.category-name \.icon,\s*\.category-select__icon \{[^}]*color: var\(--color-accent-text\);/);
  });
});

// QA fix (phone): after a tap on the submit button stops with a message, the first message is scrolled to the middle of
// the screen once (lib/scrollToAlert.js). jsdom has no scrollIntoView, so give elements one for these tests.
describe("ExpensesPage — messages scroll into view on a phone", () => {
  const scroll = vi.fn();
  beforeEach(() => {
    scroll.mockClear();
    Element.prototype.scrollIntoView = scroll;
  });
  afterEach(() => {
    delete Element.prototype.scrollIntoView;
  });

  it("scrolls the first error into view when Add Expense is tapped on an empty form", async () => {
    const user = userEvent.setup();
    mockDatabase();
    renderPage();

    await screen.findByLabelText("Category *");
    expect(scroll).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Add Expense" }));
    const error = await screen.findByText("Choose a category.");

    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.contexts[0]).toBe(error);
    expect(scroll).toHaveBeenCalledWith({ block: "center" });
  });

  it("scrolls the failed-save message into view", async () => {
    const user = userEvent.setup();
    mockDatabase({ writeError: { message: "boom" } });
    renderPage();

    await user.selectOptions(await screen.findByLabelText("Category *"), "parking");
    await user.type(screen.getByLabelText("Amount *"), "5");
    await user.click(screen.getByRole("button", { name: "Add Expense" }));
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));

    expect(scroll.mock.contexts[0]).toHaveAttribute("role", "alert");
  });
});

describe("ExpensesPage — double tap guard (PLAN-07)", () => {
  /**
   * Fires the same event twice inside one act(), so React cannot re-render (and disable the button) in between.
   * @param {(target: Element) => void} fire - fireEvent.click or fireEvent.submit.
   * @param {Element} target - the button or form.
   * @returns {Promise<void>}
   */
  const twice = (fire, target) => act(async () => { fire(target); fire(target); });

  /**
   * Makes the first car_expenses write of one kind fail and every later one succeed. Call after mockDatabase().
   * @param {"insert" | "delete"} kind - which write.
   * @param {{ inserts: object[], deletes: string[][] }} calls - mockDatabase()'s recorded calls.
   * @returns {void}
   */
  function failFirstWrite(kind, calls) {
    const original = supabase.from.getMockImplementation();
    const errorFor = (list) => (list.length === 1 ? { code: "XX000", message: "boom" } : null);
    const writes = {
      insert: (row) => {
        calls.inserts.push(row);
        const error = errorFor(calls.inserts);
        return { select: () => ({ single: () => Promise.resolve({ data: error ? null : { id: "exp-new" }, error }) }) };
      },
      delete: () => ({
        eq: (column, id) => {
          calls.deletes.push([column, id]);
          return Promise.resolve({ error: errorFor(calls.deletes) });
        },
      }),
    };
    supabase.from.mockImplementation((table) => (table === "car_expenses" ? { ...original(table), [kind]: writes[kind] } : original(table)));
  }

  it("inserts once for two submits in one tick, and saves again after a validation stop, a failure and a success", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase();
    failFirstWrite("insert", calls);
    renderPage();
    const fill = async () => {
      await user.selectOptions(screen.getByLabelText("Category *"), "parking");
      await user.type(screen.getByLabelText("Amount *"), "5");
    };
    const addButton = await screen.findByRole("button", { name: "Add Expense" });

    await user.click(addButton); // validation stop
    await fill();
    await twice(fireEvent.submit, addButton.closest("form")); // the one insert fails
    expect(calls.inserts).toHaveLength(1);

    await user.click(addButton);
    await screen.findByText("Parking expense added.");
    expect(calls.inserts).toHaveLength(2);

    await fill();
    await user.click(addButton);
    await waitFor(() => expect(calls.inserts).toHaveLength(3));
  });

  it("deletes once for two taps on the confirm in one tick, with no error, and releases after a failure and a success", async () => {
    const user = userEvent.setup();
    const calls = mockDatabase({ expensesByCar: { "car-1": [expense("e1", "2026-10-05", "parking", 5)] } });
    failFirstWrite("delete", calls);
    renderPage();
    /** Opens the row's delete confirm. @returns {Promise<void>} */
    const open = async () => user.click(await screen.findByRole("button", { name: "Delete the Parking expense of 5 Oct 2026" }));

    await open();
    await user.click(screen.getByRole("button", { name: "Delete" })); // fails
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2)); // the open confirm and the error
    expect(screen.getByText("Could not delete this expense. Please try again.")).toBeInTheDocument();

    await twice(fireEvent.click, screen.getByRole("button", { name: "Delete" }));
    expect(calls.deletes).toHaveLength(2);
    expect(await screen.findByRole("status")).toHaveTextContent("Parking expense of 5 Oct 2026 deleted.");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await open(); // the mocked reload still lists the row
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(calls.deletes).toHaveLength(3));
  });
});
