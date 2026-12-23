// Tests Log Out with the app's REAL Supabase client over a fake network (PLAN-17): the server is told before the
// screen changes, a logout the server never confirms still ends the session on this device and says so, and nothing
// left over from an old logout can touch the next login.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App.jsx";
import { CurrencyProvider } from "../currency/CurrencyContext.jsx";
import { supabase } from "../lib/supabaseClient.js";
import { AuthProvider } from "./AuthContext.jsx";

/** Stands in for the network: each test sets how it answers. Set up before supabaseClient.js is loaded. */
const network = vi.hoisted(() => {
  vi.stubEnv("VITE_SUPABASE_URL", "http://supabase.test");
  vi.stubEnv("VITE_SUPABASE_ANON_KEY", "anon");
  const fake = { fetch: null };
  vi.stubGlobal("fetch", (...args) => fake.fetch(...args));
  return fake;
});

vi.mock("../pages/DashboardPage.jsx", () => ({ default: () => <h1>Dashboard</h1> }));

const NOTICE = /You are logged out on this device\. We couldn't confirm it with our server/;
const storedSession = () => JSON.parse(localStorage.getItem(supabase.auth.storageKey));
const callsTo = (path) => network.fetch.mock.calls.filter(([url]) => String(url).includes(path));

const noContent = () => new Response(null, { status: 204 });
const refused = (status, code) => Response.json({ error_code: code, msg: code }, { status });
const offline = () => { throw new TypeError("Failed to fetch"); };
const never = () => new Promise(() => {});

/** Answers log-ins with a new session, refreshes with `refresh` and logouts with `logout` (both default to success). */
function answer({ logout = noContent, refresh = offline }) {
  network.fetch = vi.fn(async (url) => {
    if (String(url).includes("/logout")) return logout();
    if (String(url).includes("grant_type=refresh_token")) return refresh();
    return Response.json({ access_token: "d.e.f", refresh_token: "new-login", token_type: "bearer", expires_in: 3600, user: { id: "user-2" } });
  });
}

/** Numbers the refresh tokens: supabase-js remembers a refused one for a minute, which would leak between tests. */
let sessions = 0;

/** Stores a session whose access token expires in `seconds`, as supabase-js saves it. */
function storeSession(seconds) {
  localStorage.setItem(supabase.auth.storageKey, JSON.stringify({
    access_token: "a.b.c", refresh_token: `old-${++sessions}`, token_type: "bearer", expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + seconds, user: { id: "user-1", email: "driver@example.com" },
  }));
}

/** Every path shown so far, in order. */
let visited;

/** Records the current path. */
function PathProbe() {
  const { pathname } = useLocation();
  useEffect(() => { visited.push(pathname); }, [pathname]);
  return null;
}

/** Opens the Dashboard signed in; the access token expires `expiresIn` seconds after the page has loaded. */
async function openDashboard(expiresIn = 3600) {
  storeSession(3600);
  render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <AuthProvider><CurrencyProvider><App /><PathProbe /></CurrencyProvider></AuthProvider>
    </MemoryRouter>,
  );
  await screen.findByRole("heading", { name: "Dashboard" });
  storeSession(expiresIn);
}

const clickLogOut = () => fireEvent.click(screen.getByRole("button", { name: "Log Out" }));
const wait = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));

/** Fills in and submits the Log In form, and waits for the Dashboard. */
async function logIn() {
  fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "driver@example.com" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret1" } });
  fireEvent.submit(screen.getByLabelText("Password").form);
  await screen.findByRole("heading", { name: "Dashboard" });
}

beforeEach(() => {
  visited = [];
  vi.useFakeTimers({ shouldAdvanceTime: true });
  answer({});
});

afterEach(async () => {
  // Lets supabase-js give up on a refresh it is still retrying, so it cannot reach into the next test.
  await wait(31_000);
  vi.useRealTimers();
  localStorage.clear();
});

describe("Log Out", () => {
  it("leaves the screen only after the server has answered, and shows it is working until then", async () => {
    let reply;
    answer({ logout: () => new Promise((resolve) => { reply = resolve; }) });
    await openDashboard();
    screen.getByRole("button", { name: "Log Out" }).focus();
    clickLogOut();
    await wait(3000);

    expect(callsTo("/auth/v1/logout?scope=global")).toHaveLength(1);
    expect(visited).toEqual(["/dashboard"]);
    expect(storedSession()).not.toBeNull();
    const button = screen.getByRole("button", { name: "Log Out" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveFocus();
    fireEvent.click(button);
    await wait(100);
    expect(callsTo("/logout")).toHaveLength(1);

    await act(async () => reply(noContent()));
    expect(await screen.findByRole("heading", { name: "Log In" })).toBeInTheDocument();
    expect(storedSession()).toBeNull();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  // The session is over on the server when it says so (2xx) or no longer knows it (400, 401, 403, 404).
  it.each([
    ["logout answers 204", 3600, { logout: noContent }, false],
    ["logout answers 400", 3600, { logout: () => refused(400, "bad_jwt") }, false],
    ["logout answers 401", 3600, { logout: () => refused(401, "bad_jwt") }, false],
    ["logout answers 403", 3600, { logout: () => refused(403, "session_not_found") }, false],
    ["logout answers 404", 3600, { logout: () => refused(404, "user_not_found") }, false],
    ["the expired session's refresh is refused with 400", -60, { refresh: () => refused(400, "refresh_token_not_found") }, false],
    ["logout answers 429", 3600, { logout: () => refused(429, "over_request_rate_limit") }, true],
    ["logout answers 500", 3600, { logout: () => refused(500, "boom") }, true],
    ["the network is down", 3600, { logout: offline }, true],
    ["the network is down and the access token has expired", -60, { refresh: offline }, true],
    ["logout never answers", 3600, { logout: never }, true],
  ])("logs out this device when %s", async (_case, expiresIn, replies, unconfirmed) => {
    answer(replies);
    await openDashboard(expiresIn);
    clickLogOut();
    await wait(5100);

    expect(await screen.findByRole("heading", { name: "Log In" })).toBeInTheDocument();
    expect(storedSession()).toBeNull();
    expect(screen.queryByRole("button", { name: "Log Out" })).not.toBeInTheDocument();
    expect(screen.queryAllByRole("alert").map((alert) => NOTICE.test(alert.textContent))).toEqual(unconfirmed ? [true] : []);
  });

  it("shows the unconfirmed notice on Log In only, never on Sign Up", async () => {
    answer({ logout: offline });
    await openDashboard();
    clickLogOut();
    await screen.findByText(NOTICE);
    fireEvent.click(screen.getAllByRole("link", { name: "Sign Up" })[0]);

    expect(await screen.findByRole("heading", { name: "Sign Up" })).toBeInTheDocument();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it("drops the notice once someone logs in again, and the button is ready for the next logout", async () => {
    answer({ logout: offline });
    await openDashboard();
    clickLogOut();
    await screen.findByText(NOTICE);
    answer({});
    await logIn();
    clickLogOut();

    expect(await screen.findByRole("heading", { name: "Log In" })).toBeInTheDocument();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  // These replies arrive even though the request was cancelled, the worst case.
  it.each([
    ["204", noContent],
    ["500", () => refused(500, "boom")],
    ["network error", offline],
  ])("a late %s from a timed-out logout leaves the next login alone", async (_case, lateReply) => {
    let finish;
    answer({ logout: () => new Promise((resolve) => { finish = resolve; }).then(lateReply) });
    await openDashboard();
    clickLogOut();
    await wait(5100);
    await logIn();
    await act(async () => finish());
    await wait(500);

    expect(storedSession()?.refresh_token).toBe("new-login");
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Log Out" })).toBeInTheDocument();
  });

  it.each([
    ["is refused", () => refused(400, "refresh_token_not_found")],
    ["succeeds", () => Response.json({ access_token: "g.h.i", refresh_token: "old-user", token_type: "bearer", expires_in: 3600, user: { id: "user-1" } })],
  ])("a late refresh that %s after a timed-out logout leaves the next login alone", async (_case, lateReply) => {
    let finish;
    answer({ refresh: () => new Promise((resolve) => { finish = resolve; }).then(lateReply) });
    await openDashboard(-60);
    clickLogOut();
    await wait(5100);
    await logIn();
    await act(async () => finish());
    await wait(500);

    expect(storedSession()?.refresh_token).toBe("new-login");
    expect(callsTo("/logout")).toHaveLength(0);
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeInTheDocument();
  });
});

describe("the Supabase client's network requests", () => {
  it("cancels a logout request after 5 seconds, and passes every other request through untouched", async () => {
    await openDashboard();
    clickLogOut();
    await logIn();
    const [[, logout]] = callsTo("/logout");
    const [[, login]] = callsTo("grant_type=password");

    expect(logout).toMatchObject({ method: "POST", signal: expect.any(AbortSignal) });
    expect(login).not.toHaveProperty("signal");
  });
});
