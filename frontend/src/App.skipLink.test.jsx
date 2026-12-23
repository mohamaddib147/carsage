// PLAN-18: the skip-to-content link is the first Tab stop on a page that does not move focus itself (the Advisor focuses
// its message input on load, as before), activating it moves focus to <main> without touching the URL (so Back, the
// router, a password recovery hash and the auth redirect are unaffected), <main> is focusable only while it holds
// that focus (a permanent tabindex would break click-then-Tab and the phone menu), and the stylesheet keeps the link
// off screen, above the sticky header, readable, and ring-free for <main>.

import { readFileSync } from "node:fs";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App.jsx";
import { AuthProvider } from "./auth/AuthContext.jsx";
import { CurrencyProvider } from "./currency/CurrencyContext.jsx";
import { supabase } from "./lib/supabaseClient.js";

vi.mock("./lib/supabaseClient.js", () => ({
  supabase: {
    auth: {
      getSession: vi.fn(),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
      signOut: vi.fn(),
    },
  },
}));

// The screens' own data loading is not under test: each is a stub with one control, so Tab has somewhere to go.
const stub = (name) => ({ default: () => <button type="button">{name} control</button> });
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

/** Shows the router's current path and hash, so a test can see whether the URL changed. */
function LocationProbe() {
  const { pathname, hash } = useLocation();
  return <output data-testid="location">{pathname + hash}</output>;
}

/** Renders the real App (nav, guards, redirects included) at `path`, signed in or out. */
function renderAt(path, signedIn) {
  supabase.auth.getSession.mockResolvedValue({ data: { session: signedIn ? SIGNED_IN : null } });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider><CurrencyProvider>
        <LocationProbe />
        <App />
      </CurrencyProvider></AuthProvider>
    </MemoryRouter>,
  );
}

const skipLink = () => screen.getByRole("link", { name: "Skip to content" });
const main = () => screen.getByRole("main");

beforeEach(() => vi.clearAllMocks());

describe("skip link markup", () => {
  it("is the first element in the shell and points at <main>, which has no tabindex until the link is used", async () => {
    const { container } = renderAt("/dashboard", true);
    await screen.findByText("DashboardPage control");
    expect(container.querySelector(".carsage-blueprint")?.firstElementChild).toBe(skipLink());
    expect(skipLink().getAttribute("href")).toBe("#main");
    expect(main().id).toBe("main");
    expect(main()).not.toHaveAttribute("tabindex");
  });
});

describe("first Tab stop", () => {
  it.each([
    ["a signed-in route", "/dashboard", true, "DashboardPage control"],
    ["a signed-out route", "/", false, null],
    ["the sign-up route", "/signup", false, "AuthPage control"],
    ["the 404 page", "/no-such-page", false, "NotFoundPage control"],
    ["the 404 page, signed in", "/no-such-page", true, "NotFoundPage control"],
  ])("is the skip link on %s", async (_name, path, signedIn, ready) => {
    renderAt(path, signedIn);
    if (ready) await screen.findByText(ready);
    else await screen.findByRole("heading", { level: 1 });
    await userEvent.tab();
    expect(document.activeElement).toBe(skipLink());
  });

  it("a second Tab leaves the skip link for the header, not for the content", async () => {
    renderAt("/dashboard", true);
    await screen.findByText("DashboardPage control");
    await userEvent.tab();
    await userEvent.tab();
    expect(document.activeElement).not.toBe(skipLink());
    expect(main().contains(document.activeElement)).toBe(false);
  });
});

describe("activating the skip link", () => {
  it("moves focus to <main> with Enter, and the next Tab reaches the first control of the screen", async () => {
    renderAt("/dashboard", true);
    const control = await screen.findByText("DashboardPage control");
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(main());
    await userEvent.tab();
    expect(document.activeElement).toBe(control);
  });

  it("also scrolls <main> into view, because focus alone does not scroll when part of it is already on screen", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      renderAt("/dashboard", true);
      await screen.findByText("DashboardPage control");
      await userEvent.tab();
      await userEvent.keyboard("{Enter}");
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toBe(main());
    } finally {
      delete Element.prototype.scrollIntoView;
    }
  });

  it("works with a mouse click too", async () => {
    renderAt("/fuel-log", true);
    await screen.findByText("FuelLogPage control");
    await userEvent.click(skipLink());
    expect(document.activeElement).toBe(main());
  });

  it("makes <main> focusable only while it holds the focus: tabindex -1 on activation, gone again on blur", async () => {
    renderAt("/dashboard", true);
    const control = await screen.findByText("DashboardPage control");
    await userEvent.click(skipLink());
    expect(main()).toHaveAttribute("tabindex", "-1");
    control.focus();
    expect(main()).not.toHaveAttribute("tabindex");
  });

  it("works twice in a row, with or without leaving <main> in between", async () => {
    renderAt("/dashboard", true);
    const control = await screen.findByText("DashboardPage control");
    await userEvent.click(skipLink());
    await userEvent.click(skipLink());
    expect(document.activeElement).toBe(main());
    control.focus();
    expect(main()).not.toHaveAttribute("tabindex");
    await userEvent.click(skipLink());
    expect(document.activeElement).toBe(main());
    expect(main()).toHaveAttribute("tabindex", "-1");
  });

  it("still works after an in-app navigation", async () => {
    renderAt("/dashboard", true);
    await screen.findByText("DashboardPage control");
    await userEvent.click(skipLink());
    await userEvent.click(screen.getAllByRole("link", { name: "Trip Planner" })[0]);
    await screen.findByText("TripPlannerPage control");
    await userEvent.click(skipLink());
    expect(document.activeElement).toBe(main());
  });

  it("a click on plain text in the page does not focus <main>, so the next Tab keeps its place", async () => {
    const { container } = renderAt("/dashboard", true);
    await screen.findByText("DashboardPage control");
    await userEvent.click(container.querySelector(".site-footer"));
    expect(document.activeElement).not.toBe(main());
    expect(main()).not.toHaveAttribute("tabindex");
  });

  it("closing the phone menu by clicking plain content still returns focus to the Menu button", async () => {
    const { container } = renderAt("/dashboard", true);
    await screen.findByText("DashboardPage control");
    const menu = screen.getByRole("button", { name: "Menu" });
    await userEvent.click(menu);
    expect(menu).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(container.querySelector(".site-footer"));
    expect(menu).toHaveAttribute("aria-expanded", "false");
    expect(menu).toHaveFocus();
  });

  it("does not change the URL: no #main, so Back, the router and the auth redirect never see a hash", async () => {
    renderAt("/dashboard", true);
    await screen.findByText("DashboardPage control");
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByTestId("location").textContent).toBe("/dashboard");
  });

  it("cancels the browser's own anchor jump, which would write #main into the real address bar (MemoryRouter cannot show that)", async () => {
    renderAt("/dashboard", true);
    await screen.findByText("DashboardPage control");
    // fireEvent returns false when a handler called preventDefault().
    expect(fireEvent.click(skipLink())).toBe(false);
    expect(document.activeElement).toBe(main());
  });

  it("leaves a password recovery link's hash alone", async () => {
    const recovery = "/reset-password#access_token=abc&type=recovery";
    renderAt(recovery, false);
    await screen.findByText("ResetPasswordPage control");
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(main());
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(recovery));
  });

  it("leaves Landing's section anchor alone", async () => {
    renderAt("/#features", false);
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByTestId("location").textContent).toBe("/#features");
  });
});

describe("skip link and <main> styles", () => {
  const css = readFileSync("src/index.css", "utf8");
  /** The declarations of the first rule for `selector`, as an object. */
  const rule = (selector) => {
    const body = new RegExp(`\\n${selector.replace(/[.:]/g, "\\$&")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
    return Object.fromEntries([...body.matchAll(/([\w-]+): ([^;]+);/g)].map((m) => [m[1], m[2]]));
  };
  const token = (name) => new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(css)?.[1];
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);

  it("is out of the flow (fixed, moved off screen by a transform, never display:none) and comes on screen when focused", () => {
    const hidden = rule(".skip-link");
    expect(hidden.position).toBe("fixed");
    expect(hidden.transform).toMatch(/translateY\(-/);
    expect(hidden.display).toBeUndefined();
    expect(hidden.transition).toBeUndefined();
    expect(rule(".skip-link:focus").transform).toBe("none");
  });

  it("sits above the sticky header and the route loading bar", () => {
    const z = (selector) => Number(rule(selector)["z-index"]);
    expect(z(".skip-link")).toBeGreaterThan(z(".site-nav"));
    expect(z(".skip-link")).toBeGreaterThan(z(".screen-loading-bar"));
  });

  it("uses the Blueprint tokens, which no car theme changes: text 4.5:1 on the pill, ring 3:1 on the header it overlays", () => {
    expect(rule(".skip-link")["background-color"]).toBe("var(--bp-action)");
    expect(rule(".skip-link").color).toBe("var(--bp-action-text)");
    expect(rule(".skip-link:focus").outline).toBe("2px solid var(--bp-on-surface)");
    expect(contrast(token("bp-action-text"), token("bp-action"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token("bp-on-surface"), token("bp-surface"))).toBeGreaterThanOrEqual(3);
    // The brand themes only set --color-* tokens; if one ever set a --bp-* token this guard would need a per-theme check.
    expect(readFileSync("src/theme/carBrandThemes.js", "utf8")).not.toMatch(/--bp-/);
  });

  it("<main> never draws a focus ring around the page", () => {
    expect(rule(".app-main:focus").outline).toBe("none");
  });
});
