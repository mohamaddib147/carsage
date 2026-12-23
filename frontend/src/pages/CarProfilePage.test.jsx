// Tests for the Car Profile screen: viewing all fields, the empty state
// (no car yet, linking to onboarding), editing and saving a field, edit
// validation, and that a car this user doesn't own (or that doesn't
// exist) renders the same safe "not found" state rather than leaking
// anything about it or crashing.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";
import CarProfilePage from "./CarProfilePage.jsx";
import { AuthProvider } from "../auth/AuthContext.jsx";
import { supabase } from "../lib/supabaseClient.js";

const LOGGED_IN_USER = { id: "user-123", email: "driver@example.com" };

const SAMPLE_CAR = {
  id: "car-456",
  user_id: "user-123",
  make: "Toyota",
  model: "Corolla",
  year: 2020,
  engine_type: "Inline-4",
  fuel_type: "Gasoline",
  fuel_efficiency: 32,
  cylinders: 4,
  drivetrain: "fwd",
  transmission: "a",
  fuel_tank_capacity_liters: 55,
  license_plate: "ABC-123",
  vin: "1HGCM82633A004352",
};

vi.mock("../lib/supabaseClient.js", () => ({
  supabase: {
    auth: {
      getSession: vi.fn(),
      onAuthStateChange: vi.fn(() => ({
        data: { subscription: { unsubscribe: vi.fn() } },
      })),
    },
    from: vi.fn(),
    storage: { from: vi.fn() },
  },
}));

/**
 * Wires supabase.from("cars") and supabase.from("profiles") for every
 * shape CarProfilePage now queries: the specific car's full row
 * (`selectResult`, used for both the by-id and the resolved "mine" car),
 * the switcher's light-weight car list (`carsList` — defaults to just
 * `[selectResult.data]` so existing single-car tests need no changes),
 * the saved default car (`profile`), `updateResult`/`deleteResult` for a
 * car edit/delete, and `setDefaultResult` for "Set as Default" (CAR-55
 * follow-up, mentor feedback, no Jira task).
 */
function mockCarsTable({
  selectResult,
  carsById,
  carsList,
  profile = { data: { default_car_id: null }, error: null },
  updateResult,
  deleteResult,
  setDefaultResult,
}) {
  const resolvedCarsList = carsList ?? (selectResult?.data ? [selectResult.data] : []);
  const resolvedCarsById = carsById ?? (selectResult?.data ? { [selectResult.data.id]: selectResult } : {});

  // cars.select("*")...eq("id", x).maybeSingle() — one specific car's full
  // row, resolved by the requested id when multiple cars are mocked
  // (carsById), else always `selectResult` (the single-car test shape).
  const eqForDetail = vi.fn((_column, id) => ({
    maybeSingle: vi.fn().mockResolvedValue(resolvedCarsById[id] ?? selectResult ?? { data: null, error: null }),
  }));

  // cars.select("id, make, model, year")...eq(...).order(...) — the switcher list,
  // awaited directly (no .limit()/.maybeSingle() after .order() for this shape).
  const orderList = vi.fn().mockResolvedValue({ data: resolvedCarsList, error: null });
  const eqForList = vi.fn(() => ({ order: orderList }));

  const carsSelect = vi.fn((columns) =>
    typeof columns === "string" && columns.includes("*")
      ? { eq: eqForDetail }
      : { eq: eqForList },
  );

  const single = vi.fn().mockResolvedValue(updateResult ?? { data: null, error: null });
  const selectAfterUpdate = vi.fn(() => ({ single }));
  const eqForCarUpdate = vi.fn(() => ({ select: selectAfterUpdate }));
  const carsUpdate = vi.fn(() => ({ eq: eqForCarUpdate }));

  const eqForDelete = vi.fn().mockResolvedValue(deleteResult ?? { error: null });
  const carDelete = vi.fn(() => ({ eq: eqForDelete }));

  // profiles.select("default_car_id")...eq("id", x).maybeSingle()
  const maybeSingleProfile = vi.fn().mockResolvedValue(profile);
  const eqForProfileSelect = vi.fn(() => ({ maybeSingle: maybeSingleProfile }));
  const profilesSelect = vi.fn(() => ({ eq: eqForProfileSelect }));

  // profiles.update({ default_car_id }).eq("id", x) — awaited directly.
  const eqForProfileUpdate = vi.fn().mockResolvedValue(setDefaultResult ?? { data: null, error: null });
  const profilesUpdate = vi.fn(() => ({ eq: eqForProfileUpdate }));

  supabase.from.mockImplementation((table) => {
    if (table === "cars") return { select: carsSelect, update: carsUpdate, delete: carDelete };
    if (table === "profiles") return { select: profilesSelect, update: profilesUpdate };
    throw new Error(`mockCarsTable: unexpected table "${table}"`);
  });

  return {
    eqForDetail,
    eqForCarUpdate,
    update: carsUpdate,
    eqForDelete,
    delete: carDelete,
    eqForProfileUpdate,
    profilesUpdate,
  };
}

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <Routes>
          <Route path="/cars/mine" element={<CarProfilePage />} />
          <Route path="/cars/:carId" element={<CarProfilePage />} />
          <Route path="/cars/new" element={<p>Car onboarding placeholder</p>} />
          <Route path="/dashboard" element={<p>Dashboard placeholder</p>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  supabase.auth.getSession.mockResolvedValue({
    data: { session: { user: LOGGED_IN_USER } },
  });
});

describe("CarProfilePage — viewing", () => {
  it("displays all fields for the logged-in user's car at /cars/mine (normal case)", async () => {
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

    renderAt("/cars/mine");

    expect(await screen.findByText("Toyota")).toBeInTheDocument();
    expect(screen.getByText("Corolla")).toBeInTheDocument();
    expect(screen.getByText("2020")).toBeInTheDocument();
    expect(screen.getByText("Inline-4")).toBeInTheDocument();
    expect(screen.getByText("Gasoline")).toBeInTheDocument();
    expect(screen.getByText("32")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
    // Drivetrain and transmission go through the shared display formatters, not the raw stored codes.
    expect(screen.getByText("FWD")).toBeInTheDocument();
    expect(screen.getByText("Automatic")).toBeInTheDocument();
    expect(screen.queryByText("fwd")).not.toBeInTheDocument();
    expect(screen.getByText("55")).toBeInTheDocument();
    expect(screen.getByText("ABC-123")).toBeInTheDocument();
    expect(screen.getByText("1HGCM82633A004352")).toBeInTheDocument();
  });

  it("builds each spec group as a valid description list: each row is one div holding only its term and value (CAR-72)", async () => {
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

    renderAt("/cars/mine");
    await screen.findByText("Toyota");

    // PLAN-25: the 13 rows are split over three headed groups (Identity, Engine and drive, Fuel), one <dl> each.
    const lists = [...document.querySelectorAll("dl.car-profile__fields")];
    expect(lists).toHaveLength(3);
    expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Identity", "Engine and drive", "Fuel"]);
    expect(lists.flatMap((list) => [...list.children])).toHaveLength(13);
    for (const list of lists) {
      for (const row of list.children) {
        expect(row.tagName).toBe("DIV");
        expect([...row.children].map((child) => child.tagName)).toEqual(["DT", "DD"]);
        // CAR-76: the icon is an aria-hidden SVG inside the term, so the row stays a valid description list item.
        const icon = row.querySelector("dt > .car-profile__field-icon");
        expect(icon).toHaveAttribute("aria-hidden", "true");
        expect(icon.querySelector("svg.icon")).toBeInTheDocument();
      }
      // Every term and value sits directly in a row, and every row directly in its list (what axe checks).
      for (const item of list.querySelectorAll("dt, dd")) {
        expect(item.parentElement.parentElement).toBe(list);
      }
    }
    expect(within(lists[0].children[0]).getByText("Make").tagName).toBe("DT");
    expect(within(lists[0].children[0]).getByText("Toyota").tagName).toBe("DD");
  });

  it("reads the specs in group order: identity, then engine and drive, then fuel (DOM order is reading order)", async () => {
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

    renderAt("/cars/mine");
    await screen.findByText("Toyota");

    const terms = [...document.querySelectorAll("dl.car-profile__fields dt")].map((dt) => dt.textContent);
    expect(terms).toEqual([
      "Make", "Model", "Year", "License Plate", "VIN",
      "Engine Type", "Cylinders", "Drivetrain", "Transmission",
      "Fuel Type", "Gasoline Grade", "Fuel Efficiency (km/L)", "Fuel Tank Capacity (L)",
    ]);
  });

  it("shows 'Not set' for specs that were never set, quieter than a real value (edge case)", async () => {
    const {
      cylinders: _cylinders,
      drivetrain: _drivetrain,
      transmission: _transmission,
      fuel_tank_capacity_liters: _fuel_tank_capacity_liters,
      ...carWithoutAutofill
    } = SAMPLE_CAR;
    mockCarsTable({ selectResult: { data: carWithoutAutofill, error: null } });

    renderAt("/cars/mine");

    expect(await screen.findByText("Toyota")).toBeInTheDocument();
    const blanks = screen.getAllByText("Not set");
    expect(blanks).toHaveLength(4);
    for (const blank of blanks) expect(blank).toHaveClass("car-profile__blank");
    expect(screen.queryByText("-")).not.toBeInTheDocument();
    // A real value is not marked as blank.
    expect(screen.getByText("Toyota")).not.toHaveClass("car-profile__blank");
  });

  it("treats empty and whitespace-only text as blank, but a value of 0 as a value (edge case)", async () => {
    mockCarsTable({
      selectResult: { data: { ...SAMPLE_CAR, license_plate: "   ", vin: "", engine_type: null, drivetrain: " ", cylinders: 0, fuel_efficiency: 0 }, error: null },
    });

    renderAt("/cars/mine");
    await screen.findByText("Toyota");

    expect(screen.getAllByText("Not set")).toHaveLength(4);
    const zeroValues = screen.getAllByText("0");
    expect(zeroValues).toHaveLength(2);
    for (const zero of zeroValues) {
      expect(zero.tagName).toBe("DD");
      expect(zero).not.toHaveClass("car-profile__blank");
    }
  });

  it("leaves the gasoline grade row out for a diesel car instead of showing 'Not set' (edge case)", async () => {
    mockCarsTable({ selectResult: { data: { ...SAMPLE_CAR, fuel_type: "Diesel" }, error: null } });

    renderAt("/cars/mine");
    await screen.findByText("Toyota");

    expect(screen.queryByText("Gasoline Grade")).not.toBeInTheDocument();
    expect(document.querySelectorAll("dl.car-profile__fields > div")).toHaveLength(12);
  });

  it("shows the lookup's single-letter transmission code as a word (normal case)", async () => {
    mockCarsTable({ selectResult: { data: { ...SAMPLE_CAR, transmission: "m" }, error: null } });

    renderAt("/cars/mine");

    expect(await screen.findByText("Manual")).toBeInTheDocument();
  });

  it("displays a car looked up by id at /cars/:carId (normal case)", async () => {
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

    renderAt("/cars/car-456");

    expect(await screen.findByText("Toyota")).toBeInTheDocument();
  });

  it("shows an empty state linking to Car Onboarding when the user has no car yet (edge case)", async () => {
    mockCarsTable({ selectResult: { data: null, error: null } });

    renderAt("/cars/mine");

    expect(
      await screen.findByText("You haven't added a car yet."),
    ).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Add Your Car" });
    expect(link).toHaveAttribute("href", "/cars/new");
  });

  it("renders special characters in VIN as plain text, not as HTML (XSS edge case)", async () => {
    const trickyVin = "<script>alert(1)</script>O'Brien\"; DROP TABLE cars;--";
    mockCarsTable({
      selectResult: { data: { ...SAMPLE_CAR, vin: trickyVin }, error: null },
    });

    const { container } = renderAt("/cars/mine");

    expect(await screen.findByText(trickyVin)).toBeInTheDocument();
    // React escapes text content by default; confirm no actual <script> tag
    // was ever inserted into the rendered DOM.
    expect(container.querySelector("script")).toBeNull();
  });

  // QA fix: a car in the URL that is not the user's (RLS hides it: no rows, not an error) or does not exist used to say
  // "You haven't added a car yet." Now it says "Car not found" with a way back, and a failed request never leaves the page on
  // "Loading your car...".
  it("says 'Car not found' for a car id this user can't see, shows nothing of it, and offers a way back (RLS edge case)", async () => {
    mockCarsTable({ selectResult: { data: null, error: null }, carsList: [{ id: "car-mine", make: "Mazda", model: "MX-5", year: 2022 }] });

    renderAt("/cars/someone-elses-car-id");

    expect(await screen.findByRole("heading", { name: "Car not found" })).toBeInTheDocument();
    expect(screen.getByText("That car doesn't exist, or it isn't one of yours.")).toBeInTheDocument();
    expect(screen.queryByText("You haven't added a car yet.")).not.toBeInTheDocument();
    expect(screen.queryByText("Toyota")).not.toBeInTheDocument();
    expect(screen.queryByText(/Loading your car/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to Dashboard" })).toHaveAttribute("href", "/dashboard");
    expect(screen.getByRole("link", { name: "View your cars" })).toHaveAttribute("href", "/cars/mine");
  });

  it("says 'Car not found' for a car id that does not exist", async () => {
    mockCarsTable({ selectResult: { data: null, error: null } });

    renderAt("/cars/11111111-2222-3333-4444-555555555555");

    expect(await screen.findByRole("heading", { name: "Car not found" })).toBeInTheDocument();
  });

  it("says 'Car not found' for an id that is not a UUID at all (the database answers 22P02), not 'no car yet'", async () => {
    mockCarsTable({ selectResult: { data: null, error: { code: "22P02", message: "invalid input syntax for type uuid" } } });

    renderAt("/cars/not-a-uuid");

    expect(await screen.findByRole("heading", { name: "Car not found" })).toBeInTheDocument();
  });

  it("says 'Car not found' for an id with quotes or spaces without asking the database for it", async () => {
    const { eqForDetail } = mockCarsTable({ selectResult: { data: null, error: null } });

    renderAt("/cars/" + encodeURIComponent("1' or 1=1--"));

    expect(await screen.findByRole("heading", { name: "Car not found" })).toBeInTheDocument();
    expect(eqForDetail).not.toHaveBeenCalled();
    expect(supabase.from).not.toHaveBeenCalled();
    expect(screen.queryByText(/Loading your car/)).not.toBeInTheDocument();
  });

  it("leaves the loading state with a clear message when the car request fails, and when it throws", async () => {
    mockCarsTable({ selectResult: { data: null, error: { code: "500", message: "boom" } } });
    const first = renderAt("/cars/car-456");
    expect(await screen.findByRole("heading", { name: "Couldn't load this car" })).toBeInTheDocument();
    expect(screen.getByText("Check your connection and try again.")).toBeInTheDocument();
    expect(screen.queryByText(/Loading your car/)).not.toBeInTheDocument();
    first.unmount();

    supabase.from.mockImplementation(() => {
      throw new Error("network down");
    });
    renderAt("/cars/car-456");
    expect(await screen.findByRole("heading", { name: "Couldn't load this car" })).toBeInTheDocument();
    expect(screen.queryByText(/Loading your car/)).not.toBeInTheDocument();
  });

  it("still says 'You haven't added a car yet.' for /cars/mine when the user really has no car", async () => {
    mockCarsTable({ selectResult: { data: null, error: null } });

    renderAt("/cars/mine");

    expect(await screen.findByText("You haven't added a car yet.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Car not found" })).not.toBeInTheDocument();
  });
});

describe("CarProfilePage — brand badge (CAR-55)", () => {
  it("shows a brand badge next to the car name for a recognized make (normal case)", async () => {
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

    renderAt("/cars/mine");

    expect(await screen.findByLabelText("Toyota brand badge")).toBeInTheDocument();
  });

  it("shows no brand badge for an unrecognized make (edge case)", async () => {
    mockCarsTable({
      selectResult: { data: { ...SAMPLE_CAR, make: "Yugo" }, error: null },
    });

    renderAt("/cars/mine");

    expect(await screen.findByText("Yugo")).toBeInTheDocument();
    expect(screen.queryByLabelText(/brand badge/)).not.toBeInTheDocument();
  });
});

const SECOND_CAR = {
  id: "car-789",
  user_id: "user-123",
  make: "Honda",
  model: "Civic",
  year: 2019,
  fuel_type: "Gasoline",
};

describe("CarProfilePage — car switcher and default car (mentor feedback, no Jira task)", () => {
  it("shows no switcher with only one car (normal case)", async () => {
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

    renderAt("/cars/mine");

    await screen.findByText("Toyota");
    expect(screen.queryByLabelText("Car")).not.toBeInTheDocument();
  });

  it("shows a switcher with more than one car, and switching navigates to that car's own profile", async () => {
    const user = userEvent.setup();
    mockCarsTable({
      carsById: {
        "car-456": { data: SAMPLE_CAR, error: null },
        "car-789": { data: SECOND_CAR, error: null },
      },
      carsList: [SAMPLE_CAR, SECOND_CAR],
    });

    renderAt("/cars/car-456");
    await screen.findByText("Toyota");

    const carSelect = screen.getByLabelText("Car");
    expect(carSelect).toHaveValue("car-456");

    await user.selectOptions(carSelect, "car-789");

    expect(await screen.findByText("Civic")).toBeInTheDocument();
    expect(screen.queryByText("Corolla")).not.toBeInTheDocument();
  });

  it("puts the car's name before the switcher in the page (PLAN-25)", async () => {
    mockCarsTable({
      carsById: { "car-456": { data: SAMPLE_CAR, error: null } },
      carsList: [SAMPLE_CAR, SECOND_CAR],
    });

    renderAt("/cars/car-456");
    const name = await screen.findByRole("heading", { name: "Toyota Corolla" });

    expect(name.compareDocumentPosition(screen.getByLabelText("Car")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The hero's h1 is the page's only h1; the car's name does not repeat it.
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("marks the default car in the switcher's options", async () => {
    mockCarsTable({
      carsById: {
        "car-456": { data: SAMPLE_CAR, error: null },
        "car-789": { data: SECOND_CAR, error: null },
      },
      carsList: [SAMPLE_CAR, SECOND_CAR],
      profile: { data: { default_car_id: "car-789" }, error: null },
    });

    renderAt("/cars/car-456");
    await screen.findByText("Toyota");

    expect(
      screen.getByRole("option", { name: "2019 Honda Civic (Default)" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "2020 Toyota Corolla" })).toBeInTheDocument();
  });

  it("/cars/mine opens on the saved default car, not the oldest one (normal case)", async () => {
    mockCarsTable({
      carsById: {
        "car-456": { data: SAMPLE_CAR, error: null },
        "car-789": { data: SECOND_CAR, error: null },
      },
      carsList: [SAMPLE_CAR, SECOND_CAR],
      profile: { data: { default_car_id: "car-789" }, error: null },
    });

    renderAt("/cars/mine");

    expect(await screen.findByText("Civic")).toBeInTheDocument();
    expect(screen.queryByText("Corolla")).not.toBeInTheDocument();
  });

  it("/cars/mine falls back to the oldest car when no default is set (edge case)", async () => {
    mockCarsTable({
      carsById: {
        "car-456": { data: SAMPLE_CAR, error: null },
        "car-789": { data: SECOND_CAR, error: null },
      },
      carsList: [SAMPLE_CAR, SECOND_CAR],
      profile: { data: { default_car_id: null }, error: null },
    });

    renderAt("/cars/mine");

    expect(await screen.findByText("Corolla")).toBeInTheDocument();
  });

  it("shows a 'Set as Default' button for a non-default car, and it saves and flips to the 'Default car' badge", async () => {
    const user = userEvent.setup();
    const { profilesUpdate, eqForProfileUpdate } = mockCarsTable({
      carsById: {
        "car-456": { data: SAMPLE_CAR, error: null },
        "car-789": { data: SECOND_CAR, error: null },
      },
      carsList: [SAMPLE_CAR, SECOND_CAR],
      profile: { data: { default_car_id: "car-789" }, error: null },
    });

    renderAt("/cars/car-456");
    await screen.findByText("Toyota");

    expect(screen.queryByText("Default car")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Set as Default" }));

    expect(await screen.findByText("Default car")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set as Default" })).not.toBeInTheDocument();
    expect(profilesUpdate).toHaveBeenCalledWith({ default_car_id: "car-456" });
    expect(eqForProfileUpdate).toHaveBeenCalledWith("id", "user-123");
  });

  it("shows the 'Default car' badge (no button) for the car that's already the default", async () => {
    mockCarsTable({
      carsById: {
        "car-456": { data: SAMPLE_CAR, error: null },
        "car-789": { data: SECOND_CAR, error: null },
      },
      carsList: [SAMPLE_CAR, SECOND_CAR],
      profile: { data: { default_car_id: "car-456" }, error: null },
    });

    renderAt("/cars/car-456");

    expect(await screen.findByText("Default car")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set as Default" })).not.toBeInTheDocument();
  });

  it("shows a plain error and keeps the button if saving the default fails", async () => {
    const user = userEvent.setup();
    mockCarsTable({
      carsById: {
        "car-456": { data: SAMPLE_CAR, error: null },
        "car-789": { data: SECOND_CAR, error: null },
      },
      carsList: [SAMPLE_CAR, SECOND_CAR],
      profile: { data: { default_car_id: "car-789" }, error: null },
      setDefaultResult: { data: null, error: { message: "network error" } },
    });

    renderAt("/cars/car-456");
    await screen.findByText("Toyota");
    await user.click(screen.getByRole("button", { name: "Set as Default" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save that, try again.");
    expect(screen.getByRole("button", { name: "Set as Default" })).toBeInTheDocument();
  });
});

describe("CarProfilePage — editing", () => {
  it("saves an edited field via an update scoped to the car's id (normal case)", async () => {
    const user = userEvent.setup();
    const { eqForCarUpdate, update } = mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: {
        data: { ...SAMPLE_CAR, model: "Camry" },
        error: null,
      },
    });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));

    const modelInput = screen.getByLabelText("Model *");
    await user.clear(modelInput);
    await user.type(modelInput, "Camry");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ model: "Camry", make: "Toyota" }),
    );
    expect(eqForCarUpdate).toHaveBeenCalledWith("id", "car-456");
    await waitFor(() => expect(screen.getByText("Camry")).toBeInTheDocument());
  });

  it("shows a validation error and does not save when a required field is cleared (edge case)", async () => {
    const user = userEvent.setup();
    const { update } = mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
    });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));

    const makeInput = screen.getByLabelText("Make *");
    await user.clear(makeInput);
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Make is required.")).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it("shows a clear error and stays in edit mode when the update fails", async () => {
    const user = userEvent.setup();
    mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: {
        data: null,
        error: {
          code: "42501",
          message: 'new row violates row-level security policy for table "cars"',
        },
      },
    });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    // CAR-25: plain language, never the database's own wording.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("You don't have permission to do that.");
    expect(alert).not.toHaveTextContent(/row-level|violates|table/i);
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  it("discards changes when Cancel is clicked", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.clear(screen.getByLabelText("Model *"));
    await user.type(screen.getByLabelText("Model *"), "Discarded");
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.getByText("Corolla")).toBeInTheDocument();
    expect(screen.queryByText("Discarded")).not.toBeInTheDocument();
  });
});

describe("CarProfilePage — preferred gasoline grade (fuel accuracy)", () => {
  it("shows Gasoline 95 by default and saves the grade the owner picks", async () => {
    const user = userEvent.setup();
    const { update } = mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: { data: { ...SAMPLE_CAR, preferred_fuel_grade: "98_octane" }, error: null },
    });

    renderAt("/cars/mine");
    expect(await screen.findByText("Gasoline 95")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.selectOptions(screen.getByLabelText("Gasoline Grade"), "98_octane");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(update).toHaveBeenCalledWith(expect.objectContaining({ preferred_fuel_grade: "98_octane" }));
    expect(await screen.findByText("Gasoline 98")).toBeInTheDocument();
  });

  it("hides the grade for a diesel car and stores none, even if one was saved before", async () => {
    const user = userEvent.setup();
    const diesel = { ...SAMPLE_CAR, fuel_type: "Diesel", preferred_fuel_grade: "98_octane" };
    const { update } = mockCarsTable({
      selectResult: { data: diesel, error: null },
      updateResult: { data: { ...diesel, preferred_fuel_grade: null }, error: null },
    });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    expect(screen.queryByLabelText("Gasoline Grade")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(update).toHaveBeenCalledWith(expect.objectContaining({ preferred_fuel_grade: null }));
  });
});

describe("CarProfilePage — fuel tank capacity (CAR-44)", () => {
  it("saves an edited tank capacity as a number scoped to the car's id", async () => {
    const user = userEvent.setup();
    const { update } = mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: {
        data: { ...SAMPLE_CAR, fuel_tank_capacity_liters: 60 },
        error: null,
      },
    });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));

    const input = screen.getByLabelText("Fuel Tank Capacity (L)");
    expect(input).toHaveValue(55);
    await user.clear(input);
    await user.type(input, "60");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ fuel_tank_capacity_liters: 60 }),
    );
    await waitFor(() => expect(screen.getByText("60")).toBeInTheDocument());
  });

  it("allows clearing the tank capacity back to empty (saved as null)", async () => {
    const user = userEvent.setup();
    const { update } = mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: { data: { ...SAMPLE_CAR, fuel_tank_capacity_liters: null }, error: null },
    });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.clear(screen.getByLabelText("Fuel Tank Capacity (L)"));
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ fuel_tank_capacity_liters: null }),
    );
  });

  it.each([["-5"], ["0"], ["430"], ["4"]])(
    "rejects a tank capacity of %s (outside 5-200 L) without saving (invalid input)",
    async (typed) => {
      const user = userEvent.setup();
      const { update } = mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

      renderAt("/cars/mine");
      await user.click(await screen.findByRole("button", { name: "Edit" }));
      const input = screen.getByLabelText("Fuel Tank Capacity (L)");
      await user.clear(input);
      await user.type(input, typed);
      await user.click(screen.getByRole("button", { name: "Save" }));

      expect(
        await screen.findByText("Tank capacity must be between 5 and 200 liters."),
      ).toBeInTheDocument();
      expect(update).not.toHaveBeenCalled();
    },
  );

  it("accepts the boundary values 5 and 200", async () => {
    const user = userEvent.setup();
    const { update } = mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: { data: { ...SAMPLE_CAR, fuel_tank_capacity_liters: 200 }, error: null },
    });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("Fuel Tank Capacity (L)");
    await user.clear(input);
    await user.type(input, "200");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ fuel_tank_capacity_liters: 200 }),
    );
  });
});

describe("CarProfilePage — deleting (CAR-38)", () => {
  it("deletes the car and navigates to the Dashboard after confirming (normal case)", async () => {
    const user = userEvent.setup();
    const { eqForDelete } = mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
    });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Delete Car" }));
    await user.click(screen.getByRole("button", { name: "Yes, Delete" }));

    expect(eqForDelete).toHaveBeenCalledWith("id", "car-456");
    await waitFor(() =>
      expect(screen.getByText("Dashboard placeholder")).toBeInTheDocument(),
    );
  });

  it("puts Delete Car in its own Danger zone after the specs, with one sentence on what is deleted (PLAN-25)", async () => {
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

    renderAt("/cars/mine");
    const zone = await screen.findByRole("region", { name: "Danger zone" });

    expect(within(zone).getByText(/permanently removes its trips, fuel log entries, maintenance items and history, expenses and photos/)).toBeInTheDocument();
    expect(within(zone).getByText(/AI Advisor conversations are not deleted, but you can no longer open them in the app\./)).toBeInTheDocument();
    expect(within(zone).getByRole("button", { name: "Delete Car" })).toBeInTheDocument();
    // After the last spec, nothing else follows it on the page.
    const lastSpec = [...document.querySelectorAll("dl.car-profile__fields")].at(-1);
    expect(lastSpec.compareDocumentPosition(zone) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(zone.nextElementSibling).toBeNull();
    // Only one Delete Car button anywhere: the old link under the card is gone.
    expect(screen.getAllByRole("button", { name: "Delete Car" })).toHaveLength(1);
  });

  it("keeps the confirmation inside the Danger zone, in place of the sentence and trigger", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Delete Car" }));

    const zone = screen.getByRole("region", { name: "Danger zone" });
    expect(within(zone).getByRole("button", { name: "Yes, Delete" })).toBeInTheDocument();
    expect(within(zone).queryByRole("button", { name: "Delete Car" })).not.toBeInTheDocument();
    expect(within(zone).queryByText(/permanently removes its trips/)).not.toBeInTheDocument();
  });

  it("also deletes the car's photo file, only after the row is deleted", async () => {
    const user = userEvent.setup();
    const { eqForDelete } = mockCarsTable({
      selectResult: { data: { ...SAMPLE_CAR, photo_path: "user-123/car-456/photo.jpg" }, error: null },
    });
    const { remove } = mockStorage();

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Delete Car" }));
    await user.click(screen.getByRole("button", { name: "Yes, Delete" }));

    await waitFor(() => expect(remove).toHaveBeenCalledWith(["user-123/car-456/photo.jpg"]));
    expect(eqForDelete.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0]);
    await waitFor(() => expect(screen.getByText("Dashboard placeholder")).toBeInTheDocument());
  });

  it("makes no Storage call when the car has no photo", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    const { remove } = mockStorage();

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Delete Car" }));
    await user.click(screen.getByRole("button", { name: "Yes, Delete" }));
    await waitFor(() => expect(screen.getByText("Dashboard placeholder")).toBeInTheDocument());
    expect(remove).not.toHaveBeenCalled();
  });

  it("keeps the photo file when the car delete fails", async () => {
    const user = userEvent.setup();
    mockCarsTable({
      selectResult: { data: { ...SAMPLE_CAR, photo_path: "user-123/car-456/photo.jpg" }, error: null },
      deleteResult: { error: { code: "42501", message: "rls" } },
    });
    const { remove } = mockStorage();

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Delete Car" }));
    await user.click(screen.getByRole("button", { name: "Yes, Delete" }));

    expect(await screen.findByText("You don't have permission to do that.")).toBeInTheDocument();
    expect(remove).not.toHaveBeenCalled();
  });

  it("the confirmation lists everything the delete takes with it", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Delete Car" }));

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Delete this car? This also permanently deletes its trips, fuel log entries, maintenance items and their history, expenses, and photos. Your AI Advisor conversations are not deleted, but you can no longer open them in the app. This can't be undone.",
    );
  });

  it("does not delete when the confirmation is cancelled (edge case)", async () => {
    const user = userEvent.setup();
    const { delete: carDelete } = mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
    });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Delete Car" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(carDelete).not.toHaveBeenCalled();
    expect(screen.getByText("Corolla")).toBeInTheDocument();
  });

  describe("the confirm step cannot be confirmed by a double click on Delete Car (PLAN-25)", () => {
    async function openConfirm(user, extra = {}) {
      const table = mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null }, ...extra });
      renderAt("/cars/mine");
      await user.click(await screen.findByRole("button", { name: "Delete Car" }));
      return table;
    }

    it("lists Cancel before Yes, Delete, with focus on Cancel", async () => {
      await openConfirm(userEvent.setup());

      const zone = screen.getByRole("region", { name: "Danger zone" });
      expect(within(zone).getAllByRole("button").map((b) => b.textContent)).toEqual(["Cancel", "Yes, Delete"]);
      expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    });

    it("hands focus back to the Delete Car button when Cancel is pressed", async () => {
      const user = userEvent.setup();
      await openConfirm(user);

      await user.click(screen.getByRole("button", { name: "Cancel" }));

      expect(screen.getByRole("button", { name: "Delete Car" })).toHaveFocus();
    });

    it("ignores the 2nd click of a quick run on Yes, Delete, and accepts a single click", async () => {
      const { eqForDelete } = await openConfirm(userEvent.setup());
      const yes = screen.getByRole("button", { name: "Yes, Delete" });

      fireEvent.click(yes, { detail: 2 });
      fireEvent.click(yes, { detail: 3 });
      expect(eqForDelete).not.toHaveBeenCalled();

      fireEvent.click(yes, { detail: 1 });
      await waitFor(() => expect(eqForDelete).toHaveBeenCalledTimes(1));
    });

    it.each([["{Enter}"], [" "]])("still deletes once when Yes, Delete is activated from the keyboard (%j)", async (key) => {
      const user = userEvent.setup();
      const { eqForDelete } = await openConfirm(user);

      await user.tab(); // Cancel -> Yes, Delete
      expect(screen.getByRole("button", { name: "Yes, Delete" })).toHaveFocus();
      await user.keyboard(key);

      await waitFor(() => expect(eqForDelete).toHaveBeenCalledTimes(1));
    });

    it("closes the confirm step when the car is switched, so it never stays open for the other car", async () => {
      const user = userEvent.setup();
      const { eqForDelete } = mockCarsTable({
        carsById: { "car-456": { data: SAMPLE_CAR, error: null }, "car-789": { data: SECOND_CAR, error: null } },
        carsList: [SAMPLE_CAR, SECOND_CAR],
      });
      renderAt("/cars/car-456");
      await user.click(await screen.findByRole("button", { name: "Delete Car" }));
      expect(screen.getByRole("button", { name: "Yes, Delete" })).toBeInTheDocument();

      await user.selectOptions(screen.getByLabelText("Car"), "car-789");

      expect(await screen.findByText("Civic")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Yes, Delete" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Delete Car" })).not.toHaveFocus();
      expect(eqForDelete).not.toHaveBeenCalled();
    });

    it("closes the confirm step when Edit is pressed, so Cancel does not bring it back", async () => {
      const user = userEvent.setup();
      await openConfirm(user);

      await user.click(screen.getByRole("button", { name: "Edit" }));
      await user.click(screen.getByRole("button", { name: "Cancel" }));

      expect(await screen.findByRole("button", { name: "Delete Car" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Yes, Delete" })).not.toBeInTheDocument();
    });

    it("clears a failed-delete message when the confirm step is cancelled", async () => {
      const user = userEvent.setup();
      await openConfirm(user, { deleteResult: { error: { code: "XX000", message: "boom" } } });

      await user.click(screen.getByRole("button", { name: "Yes, Delete" }));
      expect(await screen.findByText("Could not delete this car. Please try again.")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await user.click(screen.getByRole("button", { name: "Delete Car" }));

      expect(screen.queryByText("Could not delete this car. Please try again.")).not.toBeInTheDocument();
    });
  });

  it.each([
    [
      "an unclassified database error",
      { code: "XX000", message: 'update or delete on table "cars" violates foreign key constraint "trips_car_id_fkey"' },
      "Could not delete this car. Please try again.",
    ],
    [
      "a permission rejection",
      { code: "42501", message: 'new row violates row-level security policy for table "cars"' },
      "You don't have permission to do that.",
    ],
    [
      "an ended session",
      { code: "PGRST301", message: "JWT expired" },
      "Your session has expired. Please log in again.",
    ],
  ])("shows a plain-language error (never the database text) and stays on the page when the delete fails: %s", async (_label, dbError, expected) => {
    const user = userEvent.setup();
    mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      deleteResult: { error: dbError },
    });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Delete Car" }));
    await user.click(screen.getByRole("button", { name: "Yes, Delete" }));

    expect(await screen.findByText(expected)).toBeInTheDocument();
    expect(screen.queryByText(/row-level|foreign key|trips_car_id_fkey|JWT/i)).not.toBeInTheDocument();
    expect(screen.getByText("Corolla")).toBeInTheDocument();
  });
});

describe("CarProfilePage — input limits (CAR-23)", () => {
  async function openEdit(user) {
    const table = mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    return table;
  }

  it.each([
    ["Make *", 60],
    ["Model *", 60],
    ["Engine Type", 60],
    ["License Plate", 20],
    ["Drivetrain", 60],
    ["Transmission", 60],
  ])("caps the %s field at %i characters", async (label, max) => {
    const user = userEvent.setup();
    await openEdit(user);

    expect(screen.getByLabelText(label)).toHaveAttribute("maxlength", String(max));
  });

  it.each([
    ["Model *", 61, "Model must be 60 characters or fewer."],
    ["Engine Type", 61, "Engine type must be 60 characters or fewer."],
    ["License Plate", 21, "License plate must be 20 characters or fewer."],
  ])("still refuses an oversized %s if the input cap is bypassed, without saving", async (label, length, message) => {
    const user = userEvent.setup();
    const { update } = await openEdit(user);

    fireEvent.change(screen.getByLabelText(label), { target: { value: "x".repeat(length) } });
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ["Fuel Efficiency (km/L)", "500", "Fuel efficiency must be between 0 and 100 km/L."],
    ["Cylinders", "99", "Cylinders must be a whole number between 1 and 16."],
  ])("rejects %s = %s and does not save", async (label, value, message) => {
    const user = userEvent.setup();
    const { update } = await openEdit(user);

    const input = screen.getByLabelText(label);
    await user.clear(input);
    await user.type(input, value);
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it("describes a database rule violation in plain words, never the constraint name", async () => {
    const user = userEvent.setup();
    mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: {
        data: null,
        error: { code: "23514", message: 'violates check constraint "cars_cylinders_range_check"' },
      },
    });
    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("outside the allowed range or length");
    expect(alert).not.toHaveTextContent("cars_cylinders_range_check");
  });
});

describe("CarProfilePage — example placeholders", () => {
  it("every text and number field in the edit form shows a realistic example", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));

    const fields = [...screen.getAllByRole("textbox"), ...screen.getAllByRole("spinbutton")];
    expect(fields.length).toBeGreaterThanOrEqual(10);
    for (const field of fields) {
      expect(field, `field #${field.id}`).toHaveAttribute("placeholder", expect.stringMatching(/^e\.g\. /));
    }
  });
});

// --- CAR-58: car photo ------------------------------------------------------

/** Wires supabase.storage.from("car-photos") for upload/createSignedUrl/remove. */
function mockStorage({ uploadError = null, signedUrl = "https://signed.example/photo.jpg", removeError = null } = {}) {
  const upload = vi.fn().mockResolvedValue({ error: uploadError });
  const createSignedUrl = vi.fn().mockResolvedValue(
    signedUrl ? { data: { signedUrl }, error: null } : { data: null, error: new Error("not found") },
  );
  const remove = vi.fn().mockResolvedValue({ error: removeError });
  supabase.storage.from.mockReturnValue({ upload, createSignedUrl, remove });
  return { upload, createSignedUrl, remove };
}

function fakeImageFile({ name = "car.jpg", type = "image/jpeg", size = 1024 } = {}) {
  return new File([new Uint8Array(size)], name, { type });
}

const CAR_WITH_PHOTO = { ...SAMPLE_CAR, photo_path: "user-123/car-456-old-uuid.jpg" };

describe("CarProfilePage — car photo (CAR-58)", () => {
  it("shows a placeholder and no Remove Photo button when the car has no photo (normal case)", async () => {
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    mockStorage();

    renderAt("/cars/mine");

    expect(await screen.findByTitle("Add photo")).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: /Toyota Corolla/ })).not.toBeInTheDocument();
    // The camera label names the file input with hidden text (aria-label is not allowed on a <label>).
    expect(screen.getByLabelText("Add photo")).toHaveAttribute("type", "file");
    expect(screen.getByTitle("Add photo")).not.toHaveAttribute("aria-label");
    expect(screen.queryByRole("button", { name: "Remove photo" })).not.toBeInTheDocument();
    expect(supabase.storage.from).not.toHaveBeenCalled();
  });

  it("shows the photo via a signed URL when the car has one (normal case)", async () => {
    mockCarsTable({ selectResult: { data: CAR_WITH_PHOTO, error: null } });
    const { createSignedUrl } = mockStorage({ signedUrl: "https://signed.example/car-456.jpg" });

    renderAt("/cars/mine");

    expect(await screen.findByRole("img", { name: "Toyota Corolla" })).toHaveAttribute(
      "src",
      "https://signed.example/car-456.jpg",
    );
    expect(createSignedUrl).toHaveBeenCalledWith("user-123/car-456-old-uuid.jpg", 3600);
    expect(screen.getByTitle("Change photo")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove photo" })).toBeInTheDocument();
  });

  it("uploads a new photo and saves it on the row; nothing to delete when there was no previous photo", async () => {
    mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: { data: { ...SAMPLE_CAR, photo_path: "user-123/car-456-new-uuid.jpg" }, error: null },
    });
    const { upload, remove } = mockStorage();

    renderAt("/cars/mine");
    await screen.findByTitle("Add photo");

    fireEvent.change(document.getElementById("carPhotoFile"), { target: { files: [fakeImageFile()] } });

    await waitFor(() => expect(screen.getByTitle("Change photo")).toBeInTheDocument());
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).toMatch(/^user-123\/car-456-.+\.jpg$/);
    expect(remove).not.toHaveBeenCalled();
  });

  it("replacing an existing photo deletes the OLD object only after the new one is saved", async () => {
    mockCarsTable({
      selectResult: { data: CAR_WITH_PHOTO, error: null },
      updateResult: { data: { ...CAR_WITH_PHOTO, photo_path: "user-123/car-456-new-uuid.jpg" }, error: null },
    });
    const { remove } = mockStorage();

    renderAt("/cars/mine");
    await screen.findByTitle("Change photo");

    fireEvent.change(document.getElementById("carPhotoFile"), { target: { files: [fakeImageFile()] } });

    await waitFor(() => expect(remove).toHaveBeenCalledWith(["user-123/car-456-old-uuid.jpg"]));
  });

  it("rejects an oversized file client-side, without touching Storage (edge case)", async () => {
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    mockStorage();

    renderAt("/cars/mine");
    await screen.findByTitle("Add photo");

    fireEvent.change(document.getElementById("carPhotoFile"), {
      target: { files: [fakeImageFile({ size: 8 * 1024 * 1024 + 1 })] },
    });

    expect(
      await screen.findByText("That image is too large. Please use a photo under 8 MB."),
    ).toBeInTheDocument();
    expect(supabase.storage.from).not.toHaveBeenCalled();
  });

  it("shows a plain message when the upload itself fails, leaving the existing photo in place", async () => {
    mockCarsTable({ selectResult: { data: CAR_WITH_PHOTO, error: null } });
    mockStorage({ uploadError: new Error("Storage is down") });

    renderAt("/cars/mine");
    await screen.findByTitle("Change photo");

    fireEvent.change(document.getElementById("carPhotoFile"), { target: { files: [fakeImageFile()] } });

    expect(await screen.findByText("Could not upload that photo. Please try again.")).toBeInTheDocument();
    // The photo shown is still the original one - nothing was swapped out.
    expect(screen.getByRole("img", { name: "Toyota Corolla" })).toHaveAttribute(
      "src",
      "https://signed.example/photo.jpg",
    );
  });

  it("cleans up the just-uploaded object if saving the row afterward fails (never leaves an orphan silently)", async () => {
    mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: { data: null, error: { code: "42501", message: "permission denied" } },
    });
    const { remove } = mockStorage();

    renderAt("/cars/mine");
    await screen.findByTitle("Add photo");

    fireEvent.change(document.getElementById("carPhotoFile"), { target: { files: [fakeImageFile()] } });

    expect(await screen.findByRole("alert")).toHaveTextContent("You don't have permission to do that.");
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    expect(remove.mock.calls[0][0][0]).toMatch(/^user-123\/car-456-.+\.jpg$/);
  });

  it("removes a photo: clears the row, then deletes the storage object (normal case)", async () => {
    const user = userEvent.setup();
    mockCarsTable({
      selectResult: { data: CAR_WITH_PHOTO, error: null },
      updateResult: { data: { ...CAR_WITH_PHOTO, photo_path: null }, error: null },
    });
    const { remove } = mockStorage();

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Remove photo" }));

    await waitFor(() => expect(screen.getByTitle("Add photo")).toBeInTheDocument());
    expect(remove).toHaveBeenCalledWith(["user-123/car-456-old-uuid.jpg"]);
    expect(screen.queryByRole("button", { name: "Remove photo" })).not.toBeInTheDocument();
  });

  it("shows a plain message when removing a photo fails, and leaves the photo in place", async () => {
    const user = userEvent.setup();
    mockCarsTable({
      selectResult: { data: CAR_WITH_PHOTO, error: null },
      updateResult: { data: null, error: { message: "Failed to fetch" } },
    });
    mockStorage();

    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Remove photo" }));

    expect(
      await screen.findByText("Could not reach the server. Check your connection and try again."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove photo" })).toBeInTheDocument();
  });
});

// QA fix (phone): after a tap on the submit button stops with a message, the first message is scrolled to the middle of
// the screen once (lib/scrollToAlert.js). jsdom has no scrollIntoView, so give elements one for these tests.
describe("CarProfilePage — messages scroll into view on a phone", () => {
  const scroll = vi.fn();
  beforeEach(() => {
    scroll.mockClear();
    Element.prototype.scrollIntoView = scroll;
  });
  afterEach(() => {
    delete Element.prototype.scrollIntoView;
  });

  it("scrolls the first error into view when Save is tapped on an invalid edit", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");

    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.clear(screen.getByLabelText("Model *"));
    expect(scroll).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Save" }));
    const error = await screen.findByText("Model is required.");

    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.contexts[0]).toBe(error);
    expect(scroll).toHaveBeenCalledWith({ block: "center" });
  });
});

describe("CarProfilePage — VIN on edit (QA fix: a <script> string was stored as a VIN)", () => {
  it.each(["<script>alert(1)</script>", "1HGCM82633A00435O", "SHORT"])("refuses %j without saving", async (vin) => {
    const user = userEvent.setup();
    const { update } = mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");

    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.clear(screen.getByLabelText("VIN")); // a full field would refuse a longer value before the format rule
    fireEvent.change(screen.getByLabelText("VIN"), { target: { value: vin } });
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("VIN must be 17 letters and digits, with no I, O or Q, or left empty.")).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it("does not re-check a VIN that was left as it is: an old short VIN does not block changing another field", async () => {
    const user = userEvent.setup();
    const oldCar = { ...SAMPLE_CAR, vin: "OLD123" }; // saved before the rule existed
    const { update } = mockCarsTable({
      selectResult: { data: oldCar, error: null },
      updateResult: { data: { ...oldCar, model: "Camry" }, error: null },
    });
    renderAt("/cars/mine");

    await user.click(await screen.findByRole("button", { name: "Edit" }));
    expect(screen.getByLabelText("VIN")).toHaveValue("OLD123");
    await user.clear(screen.getByLabelText("Model *"));
    await user.type(screen.getByLabelText("Model *"), "Camry");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ model: "Camry", vin: "OLD123" })));
    expect(screen.queryByText(/VIN must be 17 letters and digits/)).not.toBeInTheDocument();
  });

  it("blocks changing an old short VIN to another bad value, but a good one is accepted", async () => {
    const user = userEvent.setup();
    const oldCar = { ...SAMPLE_CAR, vin: "OLD123" };
    const { update } = mockCarsTable({
      selectResult: { data: oldCar, error: null },
      updateResult: { data: { ...oldCar, vin: "1HGCM82633A004352" }, error: null },
    });
    renderAt("/cars/mine");

    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.clear(screen.getByLabelText("VIN"));
    await user.type(screen.getByLabelText("VIN"), "NEW456");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("VIN must be 17 letters and digits, with no I, O or Q, or left empty.")).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();

    await user.clear(screen.getByLabelText("VIN"));
    await user.type(screen.getByLabelText("VIN"), "1HGCM82633A004352");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ vin: "1HGCM82633A004352" })));
  });

  it("accepts a VIN typed in lower case and saves it in upper case", async () => {
    const user = userEvent.setup();
    const { update } = mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: { data: { ...SAMPLE_CAR, vin: "JH4KA8260MC000000" }, error: null },
    });
    renderAt("/cars/mine");

    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.clear(screen.getByLabelText("VIN"));
    await user.type(screen.getByLabelText("VIN"), "jh4ka8260mc000000");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ vin: "JH4KA8260MC000000" })));
  });

  it("does not count typed spaces, and leaves the caret in place when one is typed in the middle", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("VIN");
    await user.clear(input);
    await user.type(input, "1HGCM633A004352");

    await user.type(input, " 82", { initialSelectionStart: 5, initialSelectionEnd: 5 });

    expect(input).toHaveValue("1HGCM82633A004352");
    expect(input.selectionStart).toBe(7);
  });

  it.each([
    ["a leading space", " JH4KA8260MC000000", "JH4KA8260MC000000"],
    ["a trailing space", "JH4KA8260MC000000 ", "JH4KA8260MC000000"],
    ["spaces, a tab and a line break inside", " JH4 KA826\t0MC\n000 000 ", "JH4KA8260MC000000"],
    ["lower case", " jh4ka 8260mc000000", "jh4ka8260mc000000"],
  ])("replaces the selected saved VIN with a paste with %s, and saves it", async (_label, pasted, shown) => {
    const user = userEvent.setup();
    const { update } = mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: { data: { ...SAMPLE_CAR, vin: "JH4KA8260MC000000" }, error: null },
    });
    renderAt("/cars/mine");

    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.tripleClick(screen.getByLabelText("VIN")); // selects the saved VIN, so the paste replaces it
    await user.paste(pasted);
    expect(screen.getByLabelText("VIN")).toHaveValue(shown);

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ vin: "JH4KA8260MC000000" })));
  });

  it("completes a VIN when the last 6 characters are pasted after 11 typed ones", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("VIN");
    await user.clear(input);
    await user.type(input, "1HGCM82633A");

    await user.paste("004352");

    expect(input).toHaveValue("1HGCM82633A004352");
  });

  it("leaves the caret after text pasted in the middle", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("VIN");
    await user.clear(input);
    await user.type(input, "1HGCM3A004352");
    input.setSelectionRange(5, 5);

    await user.paste(" 8263 ");

    expect(input).toHaveValue("1HGCM82633A004352");
    expect(input.selectionStart).toBe(9);
  });

  // jsdom performs no real drop or keyboard suggestion, so these fire the events a browser fires once it has changed the
  // value. A value set this way ignores maxLength, hence the check that the browser has no limit of its own to apply.
  it.each([
    ["dropped text", "insertFromDrop"],
    ["a keyboard suggestion", "insertReplacementText"],
  ])("cleans %s, which arrives as one input event", async (_label, inputType) => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("VIN");
    await user.clear(input);
    expect(input).not.toHaveAttribute("maxlength");

    if (inputType === "insertFromDrop") fireEvent.drop(input);
    fireEvent.input(input, { target: { value: " 1HGCM 82633A 004352XYZ" }, inputType });

    expect(input).toHaveValue("1HGCM82633A004352");
  });

  const FULL_VIN = "1HGCM82633A004352";

  it.each([
    ["a typed character", (user, input) => user.type(input, "X", { initialSelectionStart: 5, initialSelectionEnd: 5 }), 5, 5],
    ["pasted text", (user, input) => { input.setSelectionRange(5, 5); return user.paste("ABC"); }, 5, 5],
    ["two characters over one selected one", (user, input) => { input.setSelectionRange(5, 6); return user.paste("AB"); }, 6, 6],
  ])("refuses %s that would push a full VIN past 17, keeping the VIN and the caret", async (_label, add, start, end) => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("VIN"); // holds FULL_VIN, the saved one
    await user.click(input);

    await add(user, input);

    expect(input).toHaveValue(FULL_VIN);
    expect(input.selectionStart).toBe(start);
    expect(input.selectionEnd).toBe(end);
  });

  it("replaces a full VIN when it is selected and a VIN with spaces is pasted", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("VIN"); // holds FULL_VIN, the saved one
    await user.click(input);

    await user.tripleClick(input);
    await user.paste(" JH4 KA8260 MC000000 ");

    expect(input).toHaveValue("JH4KA8260MC000000");
  });

  // Refused although it was all selected: the change handler sees only the old value and the result, not the selection.
  it("refuses a 20-character paste over a selected full VIN", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("VIN"); // holds FULL_VIN, the saved one
    await user.click(input);

    await user.tripleClick(input);
    await user.paste("JH4KA8260MC000000XYZ");

    expect(input).toHaveValue(FULL_VIN);
  });

  it("cuts a 20-character paste into an empty field to 17", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.clear(screen.getByLabelText("VIN"));

    await user.paste("JH4KA8260MC000000XYZ");

    expect(screen.getByLabelText("VIN")).toHaveValue("JH4KA8260MC000000");
  });

  it("leaves the field alone during normal typing", async () => {
    const user = userEvent.setup();
    mockCarsTable({ selectResult: { data: SAMPLE_CAR, error: null } });
    renderAt("/cars/mine");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText("VIN");
    await user.clear(input);
    const write = vi.spyOn(input, "setSelectionRange"); // cleanVinInput calls it only when it rewrites the field

    await user.type(input, "1HGCM82633A004352");
    expect(input).toHaveValue("1HGCM82633A004352");
    expect(write).not.toHaveBeenCalled();

    await user.type(input, "X"); // control: a refused character is a rewrite, and the spy sees it
    expect(write).toHaveBeenCalled();
  });

  it("lets the VIN be cleared, because it is optional", async () => {
    const user = userEvent.setup();
    const { update } = mockCarsTable({
      selectResult: { data: SAMPLE_CAR, error: null },
      updateResult: { data: { ...SAMPLE_CAR, vin: null }, error: null },
    });
    renderAt("/cars/mine");

    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.clear(screen.getByLabelText("VIN"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ vin: null })));
  });
});
