// PLAN-19 / UI_TICKETS T9: every route sets its own browser title ("Fuel Log · CarSage"), Landing keeps the
// title index.html ships, and the title follows in-app navigation, Back and the signed-out redirect.

import { act, render, waitFor } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import appSource from "./App.jsx?raw";
import App from "./App.jsx";
import { AuthProvider } from "./auth/AuthContext.jsx";
import { CurrencyProvider } from "./currency/CurrencyContext.jsx";
import { supabase } from "./lib/supabaseClient.js";

// App.jsx reads the shipped title once when it loads, so stand in for index.html before the imports run.
const DEFAULT = vi.hoisted(() => {
  document.title = "Shipped default title";
  return document.title;
});

vi.mock("./lib/supabaseClient.js", () => ({
  supabase: {
    auth: {
      getSession: vi.fn(),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
      signOut: vi.fn(),
    },
  },
}));

// The screens' own data loading is not under test: each is a stub.
const stub = (name) => ({ default: () => <p>{name}</p> });
vi.mock("./pages/AuthPage.jsx", () => stub("AuthPage"));
vi.mock("./pages/ResetPasswordPage.jsx", () => stub("ResetPasswordPage"));
vi.mock("./pages/DashboardPage.jsx", () => stub("DashboardPage"));
vi.mock("./pages/CarOnboardingPage.jsx", () => stub("CarOnboardingPage"));
vi.mock("./pages/CarProfilePage.jsx", () => stub("CarProfilePage"));
vi.mock("./pages/TripPlannerPage.jsx", () => stub("TripPlannerPage"));
vi.mock("./pages/AIAdvisorPage.jsx", () => stub("AIAdvisorPage"));
vi.mock("./pages/FuelLogPage.jsx", () => stub("FuelLogPage"));
vi.mock("./pages/MaintenancePage.jsx", () => stub("MaintenancePage"));
vi.mock("./pages/ExpensesPage.jsx", () => stub("ExpensesPage"));
vi.mock("./pages/NotFoundPage.jsx", () => stub("NotFoundPage"));
vi.mock("./pages/LegalPages.jsx", () => ({ PrivacyPage: () => <p>Privacy</p>, TermsPage: () => <p>Terms</p> }));

const SIGNED_IN = { user: { id: "user-1", email: "driver@example.com" }, access_token: "token-1" };

/** Exposes the router's navigate() to the test. */
const nav = {};
function NavProbe() {
  const navigate = useNavigate();
  useEffect(() => { nav.go = navigate; });
  return null;
}

/** Renders the real App route table (nav, guards, redirects included) at `path`. */
function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider><CurrencyProvider>
        <NavProbe />
        <App />
      </CurrencyProvider></AuthProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  document.title = DEFAULT;
  supabase.auth.getSession.mockResolvedValue({ data: { session: SIGNED_IN } });
});

describe("page titles per route", () => {
  const ROUTES = [
    ["/login", "Log In · CarSage"],
    ["/signup", "Sign Up · CarSage"],
    ["/reset-password", "Reset Password · CarSage"],
    ["/terms", "Terms of Service · CarSage"],
    ["/privacy", "Privacy Policy · CarSage"],
    ["/dashboard", "Dashboard · CarSage"],
    ["/cars/new", "Add a car · CarSage"],
    ["/cars/mine", "Car Profile · CarSage"],
    ["/cars/3f2a", "Car Profile · CarSage"],
    ["/trip-planner", "Trip Planner · CarSage"],
    ["/advisor", "AI Advisor · CarSage"],
    ["/fuel-log", "Fuel Log · CarSage"],
    ["/maintenance", "Maintenance · CarSage"],
    ["/expenses", "Expenses · CarSage"],
    ["/nowhere", "Page Not Found · CarSage"],
  ];

  it.each(ROUTES)("%s has the title %s", async (path, title) => {
    renderAt(path);
    await waitFor(() => expect(document.title).toBe(title));
  });

  it("covers every route App.jsx declares, so a new screen cannot silently get the 404 title", () => {
    const declared = [...appSource.matchAll(/path="([^"]+)"/g)].map((m) => m[1]).filter((p) => p !== "*");
    expect(declared.length).toBeGreaterThan(10);
    for (const path of declared) {
      // A :param stands for any one segment, so /cars/:carId is covered by the /cars/3f2a sample.
      const pattern = new RegExp("^" + path.replace(/:\w+/g, "[^/]+") + "$");
      expect(path === "/" || ROUTES.some(([sample]) => pattern.test(sample)), path + " is missing from ROUTES").toBe(true);
    }
  });

  it("gives every screen its own title (Car Profile is one screen on two paths)", () => {
    const titles = ROUTES.filter(([path]) => path !== "/cars/3f2a").map(([, title]) => title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it("keeps the shipped title on Landing", () => {
    renderAt("/");
    expect(document.title).toBe(DEFAULT);
  });

  it.each([
    ["/fuel-log/", "Fuel Log · CarSage"],
    ["/Fuel-Log", "Fuel Log · CarSage"],
    ["/cars/NEW", "Add a car · CarSage"],
    ["/cars", "Page Not Found · CarSage"],
    ["/cars/", "Page Not Found · CarSage"],
    ["/cars/a/b", "Page Not Found · CarSage"],
    ["/constructor", "Page Not Found · CarSage"],
  ])("edge case: %s", async (path, title) => {
    renderAt(path);
    await waitFor(() => expect(document.title).toBe(title));
  });
});

describe("page titles follow navigation", () => {
  it("updates on in-app navigation, on Back, and returns to the shipped title on Landing", async () => {
    renderAt("/fuel-log");
    await waitFor(() => expect(document.title).toBe("Fuel Log · CarSage"));

    act(() => nav.go("/expenses"));
    await waitFor(() => expect(document.title).toBe("Expenses · CarSage"));

    act(() => nav.go(-1));
    await waitFor(() => expect(document.title).toBe("Fuel Log · CarSage"));

    act(() => nav.go("/"));
    await waitFor(() => expect(document.title).toBe(DEFAULT));
  });

  it("ends a signed-out visit to /dashboard with the Log In title", async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: null } });
    renderAt("/dashboard");
    await waitFor(() => expect(document.title).toBe("Log In · CarSage"));
  });
});
