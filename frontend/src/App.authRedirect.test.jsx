// CAR-71: a signed-in user who opens /login or /signup goes to the Dashboard
// (replace, so Back doesn't loop), but /reset-password is never redirected: a
// Supabase recovery link signs the browser in before the reset form shows.
// Rendered through the real App route table, so wrapping the reset route by
// mistake fails here. Nothing redirects while the first session check runs.

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App.jsx";
import { AuthProvider } from "./auth/AuthContext.jsx";
import { loginDestination, safeReturnPath } from "./auth/loginDestination.js";
import { CurrencyProvider } from "./currency/CurrencyContext.jsx";
import { supabase } from "./lib/supabaseClient.js";

vi.mock("./lib/supabaseClient.js", () => ({
  supabase: {
    auth: {
      getSession: vi.fn(),
      onAuthStateChange: vi.fn(),
      signOut: vi.fn(),
      admin: { signOut: vi.fn(async () => ({ error: null })) },
      storage: { removeItem: vi.fn() },
      signInWithPassword: vi.fn(),
      updateUser: vi.fn(),
    },
  },
}));

// The destination screens' own data loading is not under test here.
vi.mock("./pages/DashboardPage.jsx", () => ({ default: () => <h1>Dashboard</h1> }));
vi.mock("./pages/FuelLogPage.jsx", () => ({ default: () => <h1>Fuel Log</h1> }));
vi.mock("./pages/MaintenancePage.jsx", () => ({ default: () => <h1>Maintenance</h1> }));

const SIGNED_IN = { user: { id: "user-1", email: "driver@example.com" }, access_token: "token-1" };

/** The listener AuthProvider registered, to fire auth events as supabase-js would. */
let authListener;

beforeEach(() => {
  vi.clearAllMocks();
  authListener = undefined;
  supabase.auth.onAuthStateChange.mockImplementation((callback) => {
    authListener = callback;
    return { data: { subscription: { unsubscribe: vi.fn() } } };
  });
  supabase.auth.getSession.mockResolvedValue({ data: { session: null } });
});

function fireAuthEvent(event, session) {
  act(() => authListener(event, session));
}

/** Shows where the router is and how it got there, and offers a Back button. */
function LocationProbe() {
  const location = useLocation();
  const navigationType = useNavigationType();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="path">{location.pathname + location.search + location.hash}</output>
      <output data-testid="navigation-type">{navigationType}</output>
      <output data-testid="from">{location.state?.from?.pathname ?? "none"}</output>
      <button type="button" onClick={() => navigate(-1)}>Probe back</button>
    </>
  );
}

function renderApp(entries, initialIndex = entries.length - 1) {
  return render(
    <MemoryRouter initialEntries={entries} initialIndex={initialIndex}>
      <AuthProvider><CurrencyProvider>
        <App />
        <LocationProbe />
      </CurrencyProvider></AuthProvider>
    </MemoryRouter>,
  );
}

const path = () => screen.getByTestId("path").textContent;

/** Fills in and submits the Log In form; the fake server accepts it and signs the user in. */
async function logIn(user) {
  supabase.auth.signInWithPassword.mockImplementation(async () => {
    fireAuthEvent("SIGNED_IN", SIGNED_IN);
    return { data: { session: SIGNED_IN }, error: null };
  });
  await screen.findByRole("heading", { name: "Log In" });
  await user.type(screen.getByLabelText(/email/i), "driver@example.com");
  await user.type(screen.getByLabelText(/^password$/i), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Log In" }));
}

describe("CAR-71: signed-out visitors see the forms", () => {
  it.each([
    ["/login", "Log In"],
    ["/signup", "Sign Up"],
  ])("%s shows the %s form and stays put", async (route, heading) => {
    renderApp([route]);

    expect(await screen.findByRole("heading", { name: heading })).toBeInTheDocument();
    expect(screen.getByLabelText(/email/i)).toBeInTheDocument();
    expect(path()).toBe(route);
  });
});

describe("CAR-71: signed-in visitors skip Log In and Sign Up", () => {
  beforeEach(() => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: SIGNED_IN } });
  });

  it.each(["/login", "/signup"])("%s goes to the Dashboard, the same place a successful log-in goes", async (route) => {
    renderApp([route]);

    expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeInTheDocument();
    expect(path()).toBe("/dashboard");
    expect(screen.queryByRole("heading", { name: /^(Log In|Sign Up)$/ })).not.toBeInTheDocument();
  });

  it("replaces the history entry: Back returns to the page before /login, not to /login (no loop)", async () => {
    const user = userEvent.setup();
    renderApp(["/", "/login"]);

    await screen.findByRole("heading", { name: "Dashboard" });
    expect(screen.getByTestId("navigation-type").textContent).toBe("REPLACE");

    await user.click(screen.getByRole("button", { name: "Probe back" }));
    await waitFor(() => expect(path()).toBe("/"));
  });

  it("sends the user back to the protected screen that sent them to log in, like a log-in does", async () => {
    render(
      <MemoryRouter initialEntries={[{ pathname: "/login", state: { from: { pathname: "/fuel-log" } } }]}>
        <AuthProvider><CurrencyProvider>
          <App />
          <LocationProbe />
        </CurrencyProvider></AuthProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(path()).toBe("/fuel-log"));
  });

  it("a log-in on the form lands on the Dashboard once, with no loop between the two redirects", async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: null } });
    const user = userEvent.setup();
    renderApp(["/", "/login"]);

    await logIn(user);

    expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeInTheDocument();
    expect(path()).toBe("/dashboard");
    await user.click(screen.getByRole("button", { name: "Probe back" }));
    await waitFor(() => expect(path()).toBe("/"));
  });
});

describe("CAR-71: /reset-password is never redirected", () => {
  it("a signed-in (recovery) session sees the reset form and stays", async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: SIGNED_IN } });
    renderApp(["/reset-password"]);

    expect(await screen.findByRole("heading", { name: "Set a new password" })).toBeInTheDocument();
    expect(await screen.findByLabelText("New password")).toBeInTheDocument();
    expect(path()).toBe("/reset-password");
  });

  it.each([
    ["the recovery link's URL hash (type=recovery, this app's implicit flow)", "/reset-password#access_token=abc&refresh_token=def&expires_in=3600&token_type=bearer&type=recovery"],
    ["a ?code= parameter (PKCE flow, if it were ever turned on)", "/reset-password?code=0b8b4e52-recovery-code"],
  ])("with %s, the reset form shows and the URL is untouched", async (_label, url) => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: SIGNED_IN } });
    renderApp([url]);

    expect(await screen.findByLabelText("New password")).toBeInTheDocument();
    expect(path()).toBe(url);
    expect(screen.queryByRole("heading", { name: "Dashboard" })).not.toBeInTheDocument();
  });

  it("a PASSWORD_RECOVERY event arriving after the page loaded shows the form and does not redirect", async () => {
    renderApp(["/reset-password#type=recovery"]);
    expect(await screen.findByText(/This reset link has expired or was already used/)).toBeInTheDocument();

    fireAuthEvent("PASSWORD_RECOVERY", SIGNED_IN);

    expect(await screen.findByLabelText("New password")).toBeInTheDocument();
    expect(path()).toBe("/reset-password#type=recovery");
  });

  it("a SIGNED_IN event on the reset page (already signed in, then the recovery event) still does not redirect", async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: SIGNED_IN } });
    renderApp(["/reset-password"]);
    await screen.findByLabelText("New password");

    fireAuthEvent("SIGNED_IN", SIGNED_IN);
    fireAuthEvent("PASSWORD_RECOVERY", SIGNED_IN);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(path()).toBe("/reset-password");
    expect(screen.getByLabelText("New password")).toBeInTheDocument();
  });
});

describe("CAR-71: nothing redirects while the first session check is still running", () => {
  it("a signed-in visitor to /login: no redirect and no visible login form until the check ends, then the Dashboard", async () => {
    let finishCheck;
    supabase.auth.getSession.mockReturnValue(new Promise((resolve) => { finishCheck = resolve; }));
    const { container } = renderApp(["/login"]);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(path()).toBe("/login");
    // The form is mounted in place (no layout jump) but hidden and inert.
    expect(container.querySelector("#email")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Log In" })).not.toBeInTheDocument();
    expect(container.querySelector("[inert]")).toContainElement(container.querySelector("#email"));

    await act(async () => finishCheck({ data: { session: SIGNED_IN } }));

    expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeInTheDocument();
    expect(path()).toBe("/dashboard");
  });

  it("a signed-out visitor: the form becomes visible and usable once the check ends, without a redirect", async () => {
    let finishCheck;
    supabase.auth.getSession.mockReturnValue(new Promise((resolve) => { finishCheck = resolve; }));
    const { container } = renderApp(["/signup"]);
    const emailInput = container.querySelector("#email");

    await act(async () => finishCheck({ data: { session: null } }));

    expect(await screen.findByRole("heading", { name: "Sign Up" })).toBeInTheDocument();
    expect(container.querySelector("[inert]")).not.toBeInTheDocument();
    // The same input element: the form was not remounted when it appeared.
    expect(container.querySelector("#email")).toBe(emailInput);
    expect(path()).toBe("/signup");
  });
});

describe("CAR-71: after Log Out", () => {
  it("/login opens normally, with no redirect loop", async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: SIGNED_IN } });
    supabase.auth.signOut.mockImplementation(async () => {
      fireAuthEvent("SIGNED_OUT", null);
      return { error: null };
    });
    const user = userEvent.setup();
    renderApp(["/dashboard"]);
    await screen.findByRole("heading", { name: "Dashboard" });

    await user.click(screen.getByRole("button", { name: "Log Out" }));

    expect(await screen.findByRole("heading", { name: "Log In" })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(path()).toBe("/login");
    expect(screen.queryByRole("heading", { name: "Dashboard" })).not.toBeInTheDocument();
  });
});

describe("where the next log-in goes", () => {
  const DEEP_LINK = "/maintenance?car=car-2#item-7";

  /** Makes Log Out end the session like supabase-js: "early" lets the screen redirect before signOut() resolves. */
  function answerLogOut(order) {
    supabase.auth.signOut.mockImplementation(async () => {
      fireAuthEvent("SIGNED_OUT", null);
      if (order === "early") await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      return { error: null };
    });
  }

  it("a signed-out visitor who opens a deep link gets the query and hash back after logging in", async () => {
    const user = userEvent.setup();
    renderApp([DEEP_LINK]);

    await logIn(user);

    expect(await screen.findByRole("heading", { name: "Maintenance" })).toBeInTheDocument();
    expect(path()).toBe(DEEP_LINK);
  });

  it.each([
    ["the tabs", 0],
    ["the links under the form", -1],
  ])("switching to Sign Up and back with %s keeps the deep link and leaves no old /login behind", async (_label, index) => {
    answerLogOut("late");
    const user = userEvent.setup();
    renderApp(["/terms", DEEP_LINK]);
    await screen.findByRole("heading", { name: "Log In" });

    await user.click(screen.getAllByRole("link", { name: "Sign Up" }).at(index));
    await screen.findByRole("heading", { name: "Sign Up" });
    await user.click(screen.getAllByRole("link", { name: "Log In" }).at(index));
    await logIn(user);
    await waitFor(() => expect(path()).toBe(DEEP_LINK));

    await user.click(await screen.findByRole("button", { name: "Log Out" }));
    await screen.findByRole("heading", { name: "Log In" });
    await user.click(screen.getByRole("button", { name: "Probe back" }));
    await waitFor(() => expect(path()).toBe("/terms"));
  });

  it("an expired session returns to the page the user was on", async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: SIGNED_IN } });
    const user = userEvent.setup();
    renderApp([DEEP_LINK]);
    await screen.findByRole("heading", { name: "Maintenance" });

    fireAuthEvent("SIGNED_OUT", null);
    await logIn(user);

    await waitFor(() => expect(path()).toBe(DEEP_LINK));
  });

  it.each(["late", "early"])("after Log Out it is the Dashboard, with one /login entry (redirect %s)", async (order) => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: SIGNED_IN } });
    answerLogOut(order);
    const user = userEvent.setup();
    renderApp(["/terms", "/fuel-log"]);
    await screen.findByRole("heading", { name: "Fuel Log" });

    await user.click(screen.getByRole("button", { name: "Log Out" }));
    await screen.findByRole("heading", { name: "Log In" });
    expect(screen.getByTestId("from").textContent).toBe("none");

    // One step back is the page before the one that was logged out of, not a second /login.
    await user.click(screen.getByRole("button", { name: "Probe back" }));
    await waitFor(() => expect(path()).toBe("/terms"));

    await user.click(screen.getByRole("link", { name: "Sign Up / Log In" }));
    await logIn(user);
    await waitFor(() => expect(path()).toBe("/dashboard"));
  });

  it("after Log Out it is the Dashboard even from an older protected page reached with Back", async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: SIGNED_IN } });
    answerLogOut("late");
    const user = userEvent.setup();
    renderApp(["/maintenance", "/fuel-log"]);
    await screen.findByRole("heading", { name: "Fuel Log" });
    await user.click(screen.getByRole("button", { name: "Log Out" }));
    await screen.findByRole("heading", { name: "Log In" });

    await user.click(screen.getByRole("button", { name: "Probe back" }));
    await logIn(user);

    expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeInTheDocument();
    expect(path()).toBe("/dashboard");
  });

  it("after Log Out it is the Dashboard even if the session was refreshed while waiting for the server", async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: SIGNED_IN } });
    answerLogOut("late");
    const user = userEvent.setup();
    renderApp(["/fuel-log"]);
    await screen.findByRole("heading", { name: "Fuel Log" });
    supabase.auth.getSession.mockImplementation(async () => {
      fireAuthEvent("TOKEN_REFRESHED", SIGNED_IN);
      return { data: { session: SIGNED_IN } };
    });

    await user.click(screen.getByRole("button", { name: "Log Out" }));

    await screen.findByRole("heading", { name: "Log In" });
    expect(screen.getByTestId("from").textContent).toBe("none");
  });

  it("a session that expires after a logout and a new log-in still returns to its page", async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: SIGNED_IN } });
    answerLogOut("late");
    const user = userEvent.setup();
    renderApp(["/fuel-log"]);
    await user.click(await screen.findByRole("button", { name: "Log Out" }));
    await logIn(user);
    await screen.findByRole("heading", { name: "Dashboard" });

    fireAuthEvent("SIGNED_OUT", null);

    await screen.findByRole("heading", { name: "Log In" });
    expect(screen.getByTestId("from").textContent).toBe("/dashboard");
  });
});

describe("CAR-71: the return path after logging in can only be a path inside this app", () => {
  it.each([
    ["/fuel-log", "/fuel-log"],
    ["/cars/abc-123", "/cars/abc-123"],
    [undefined, "/dashboard"],
    [null, "/dashboard"],
    [42, "/dashboard"],
    ["", "/dashboard"],
    ["fuel-log", "/dashboard"],
    ["//evil.example", "/dashboard"],
    ["/\\evil.example", "/dashboard"],
    ["/cars//x", "/dashboard"],
    ["https://evil.example/", "/dashboard"],
    ["javascript:alert(1)", "/dashboard"],
    ["/dash\nboard", "/dashboard"],
    ["/login", "/dashboard"],
    ["/signup/", "/dashboard"],
    ["/LOGIN", "/dashboard"],
    ["/login?x=1", "/dashboard"],
    ["/signup#x", "/dashboard"],
  ])("%j -> %s", (input, expected) => {
    expect(safeReturnPath(input)).toBe(expected);
  });

  it("reads the router state that ProtectedRoute sets, and nothing else", () => {
    expect(loginDestination({ state: { from: { pathname: "/expenses" } } })).toBe("/expenses");
    expect(loginDestination({ state: null })).toBe("/dashboard");
    expect(loginDestination({ search: "?next=/expenses" })).toBe("/dashboard");
    expect(loginDestination(undefined)).toBe("/dashboard");
  });

  it.each([
    [{ pathname: "/maintenance", search: "?car=c-1", hash: "#item-7" }, "/maintenance?car=c-1#item-7"],
    [{ pathname: "/maintenance", search: "?car=c-1", hash: "" }, "/maintenance?car=c-1"],
    [{ pathname: "/maintenance", search: "", hash: "#item-7" }, "/maintenance#item-7"],
    // Open-redirect attempts through the query and the hash.
    [{ pathname: "/", search: "/evil.example" }, "/dashboard"],
    [{ pathname: "/", hash: "/evil.example" }, "/dashboard"],
    [{ pathname: "/", search: "\\evil.example" }, "/dashboard"],
    [{ pathname: "", search: "//evil.example" }, "/dashboard"],
    [{ pathname: "", hash: "https://evil.example" }, "/dashboard"],
    [{ search: "/evil.example" }, "/dashboard"],
    [{ pathname: "/fuel-log", search: "?next=//evil.example" }, "/dashboard"],
    [{ pathname: "/fuel-log", hash: "#https://evil.example" }, "/dashboard"],
    [{ pathname: "/fuel-log", search: "?a=\\evil.example" }, "/dashboard"],
    [{ pathname: "/fuel-log", hash: "#a\nb" }, "/dashboard"],
    [{ pathname: "/login", search: "?x=1" }, "/dashboard"],
    // A Supabase sign-in reply (a cancelled Google log-in, say) must not go back into the address bar.
    [{ pathname: "/dashboard", search: "?error=access_denied", hash: "#error=access_denied" }, "/dashboard"],
    [{ pathname: "/fuel-log", hash: "#access_token=a.b.c&refresh_token=d" }, "/dashboard"],
    [{ pathname: "/fuel-log", hash: "#x=1&%61ccess_token=a.b.c" }, "/dashboard"],
  ])("from %j -> %s", (from, expected) => {
    expect(loginDestination({ state: { from } })).toBe(expected);
  });
});
