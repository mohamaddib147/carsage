// Landing renders immediately. Other routes, including authentication, load on demand.
// The shared Supabase dependency stays in its own cacheable chunk.
// Follow-up: lazyScreen() is React.lazy that also counts in-flight downloads,
// so a thin bar (and aria-busy on <main>) appears when a screen takes longer
// than ~300 ms; ScreenErrorBoundary shows a message and a Reload button if a
// screen fails to download or render. See lib/screenLoading.js and
// lib/chunkReload.js (the one-time reload after a new deploy).

import { Suspense, useEffect, useLayoutEffect, useRef } from "react";
import { Route, Routes, useLocation } from "react-router-dom";
import ColdStartBanner from "./components/ColdStartBanner.jsx";
import RouteLoading from "./components/RouteLoading.jsx";
import ScreenErrorBoundary from "./components/ScreenErrorBoundary.jsx";
import ScreenLoadingBar from "./components/ScreenLoadingBar.jsx";
import SiteFooter from "./components/SiteFooter.jsx";
import SiteNav from "./components/SiteNav.jsx";
import ProtectedRoute from "./components/ProtectedRoute.jsx";
import RedirectIfSignedIn from "./components/RedirectIfSignedIn.jsx";
import { lazyScreen } from "./lib/screenLoading.js";
import { useSlowScreenLoad } from "./lib/useSlowScreenLoad.js";
import LandingPage from "./pages/LandingPage.jsx";
import { t } from "./i18n/index.js";

const AuthPage = lazyScreen(() => import("./pages/AuthPage.jsx"));

const ResetPasswordPage = lazyScreen(() => import("./pages/ResetPasswordPage.jsx"));
const DashboardPage = lazyScreen(() => import("./pages/DashboardPage.jsx"));
const CarOnboardingPage = lazyScreen(() => import("./pages/CarOnboardingPage.jsx"));
const CarProfilePage = lazyScreen(() => import("./pages/CarProfilePage.jsx"));
const TripPlannerPage = lazyScreen(() => import("./pages/TripPlannerPage.jsx"));
const AIAdvisorPage = lazyScreen(() => import("./pages/AIAdvisorPage.jsx"));
const FuelLogPage = lazyScreen(() => import("./pages/FuelLogPage.jsx"));
const MaintenancePage = lazyScreen(() => import("./pages/MaintenancePage.jsx"));
const ExpensesPage = lazyScreen(() => import("./pages/ExpensesPage.jsx"));
// LegalPages.jsx has two named exports; both share one chunk. The `m &&` keeps
// an empty module (a swallowed failed download, see lazyScreen) empty.
const PrivacyPage = lazyScreen(() => import("./pages/LegalPages.jsx").then((m) => m && { default: m.PrivacyPage }));
const TermsPage = lazyScreen(() => import("./pages/LegalPages.jsx").then((m) => m && { default: m.TermsPage }));
const NotFoundPage = lazyScreen(() => import("./pages/NotFoundPage.jsx"));

// Per-screen browser titles ("Fuel Log · CarSage"). Names match the nav and the page headings. Landing (null) keeps
// the title index.html ships, captured once here before any screen changes it.
const DEFAULT_TITLE = t(document.title);
const SCREEN_NAMES = {
  "/": null, "/login": t("Log In"), "/signup": t("Sign Up"), "/reset-password": t("Reset Password"),
  "/terms": t("Terms of Service"), "/privacy": t("Privacy Policy"), "/dashboard": t("Dashboard"), "/cars/new": t("Add a car"),
  "/cars/mine": t("Car Profile"), "/trip-planner": t("Trip Planner"), "/advisor": t("AI Advisor"), "/fuel-log": t("Fuel Log"),
  "/maintenance": t("Maintenance"), "/expenses": t("Expenses"),
};

/**
 * The browser title for a path. Matches the way the router does: case-insensitive, trailing slash ignored.
 * @param {string} pathname current location path
 * @returns {string} the full title; unknown paths get the 404 title
 */
function titleFor(pathname) {
  const path = pathname.toLowerCase().replace(/\/+$/, "") || "/";
  // /cars/<id> is the same Car Profile screen as /cars/mine.
  const name = path in SCREEN_NAMES ? SCREEN_NAMES[path] : /^\/cars\/[^/]+$/.test(path) ? t("Car Profile") : t("Page Not Found");
  return name ? t`${name} · CarSage` : DEFAULT_TITLE;
}

/**
 * Blur handler for <main>: it is only focusable while it holds focus from the skip link.
 * @param {FocusEvent} event
 * @returns {void}
 */
function dropTabIndex(event) {
  event.currentTarget.removeAttribute("tabindex");
}

/**
 * Application root: renders the nav and the route table.
 * @returns {JSX.Element}
 */
function App() {
  const { pathname } = useLocation();
  const slowScreenLoad = useSlowScreenLoad();

  // CAR-75: the page fade and the Dashboard card entrance (index.css) play only after an in-app navigation, never
  // on a fresh page load, where they would delay the largest contentful paint by their own duration (measured:
  // Landing 80 ms -> 360 ms). This marks <html> on the first navigation away from the page the visit started on. It
  // is a layout effect so the mark is there before the new screen paints, and the fade starts at its first frame.
  const firstPathname = useRef(pathname);
  useLayoutEffect(() => {
    if (pathname !== firstPathname.current) document.documentElement.dataset.routed = "true";
  }, [pathname]);

  useEffect(() => {
    document.title = titleFor(pathname);
  }, [pathname]);

  // PLAN-18: a plain "#main" anchor would put a hash in the address (a second Back press, a hash Landing's section
  // scroll and the router would read, and it would replace a password recovery link's hash), so the click is handled
  // here and the href only serves "open in a new tab" and assistive technology.
  const mainRef = useRef(null);
  /**
   * Skip link click: makes <main> focusable, focuses it and scrolls its top into view (below the sticky header, by
   * the page's scroll-padding-top), and leaves the URL alone. Focus alone would not scroll when part of <main> is
   * already on screen. <main> has no tabindex otherwise: a permanent one would take the focus of every click on plain
   * text (the next Tab would restart from <main>) and would count as a control in SiteNav's "click on plain content"
   * check. dropTabIndex removes it again when focus leaves.
   * @param {React.MouseEvent<HTMLAnchorElement>} event
   * @returns {void}
   */
  function skipToContent(event) {
    event.preventDefault();
    const main = mainRef.current;
    if (!main) return;
    main.tabIndex = -1;
    main.addEventListener("blur", dropTabIndex, { once: true }); // the same function twice is one listener
    main.focus();
    main.scrollIntoView?.(); // optional call: jsdom has no scrollIntoView
  }

  return (
    <div className="carsage-blueprint">
      <a className="skip-link" href="#main" onClick={skipToContent}>{t("Skip to content")}</a>
      <ScreenLoadingBar active={slowScreenLoad} />
      <SiteNav />
      <ColdStartBanner />
      <main id="main" className="app-main" ref={mainRef} aria-busy={slowScreenLoad}>
        {/* One boundary for all lazy screens: the skeleton stands in for
            the page while its chunk downloads; nav and footer stay put.
            The error boundary around it shows a Reload button if a screen
            can't download or render, and resets when the path changes. */}
        <ScreenErrorBoundary resetKey={pathname}>
          <Suspense fallback={<RouteLoading />}>
            <Routes>
              <Route path="/" element={<LandingPage />} />
              {/* CAR-71: signed-in users skip Log In / Sign Up. Never the
                  reset page: a recovery link signs the user in first. */}
              <Route path="/login" element={<RedirectIfSignedIn><AuthPage /></RedirectIfSignedIn>} />
              <Route path="/signup" element={<RedirectIfSignedIn><AuthPage /></RedirectIfSignedIn>} />
              <Route path="/reset-password" element={<ResetPasswordPage />} />
              <Route path="/terms" element={<TermsPage />} />
              <Route path="/privacy" element={<PrivacyPage />} />
              <Route
                path="/dashboard"
                element={
                  <ProtectedRoute>
                    <DashboardPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/cars/new"
                element={
                  <ProtectedRoute>
                    <CarOnboardingPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/cars/mine"
                element={
                  <ProtectedRoute>
                    <CarProfilePage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/cars/:carId"
                element={
                  <ProtectedRoute>
                    <CarProfilePage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/trip-planner"
                element={
                  <ProtectedRoute>
                    <TripPlannerPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/advisor"
                element={
                  <ProtectedRoute>
                    <AIAdvisorPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/fuel-log"
                element={
                  <ProtectedRoute>
                    <FuelLogPage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/maintenance"
                element={
                  <ProtectedRoute>
                    <MaintenancePage />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/expenses"
                element={
                  <ProtectedRoute>
                    <ExpensesPage />
                  </ProtectedRoute>
                }
              />
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
          </Suspense>
        </ScreenErrorBoundary>
        {/* CAR-52: rendered once here (not per page) so Terms of Service /
            Privacy Policy are linked from every screen's footer. */}
        <SiteFooter />
      </main>
    </div>
  );
}

export default App;
