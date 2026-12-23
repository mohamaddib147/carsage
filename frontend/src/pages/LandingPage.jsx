// Landing screen — the public marketing page every visitor sees first.
// Blueprint remodel: the hero is BlueprintHero's wide landing layout with the approved copy (lib/heroes.js).
// Sections below it follow the earlier Stitch landing reference
// for the in-scope parts (hero, feature highlight cards, reassurance
// strip, closing CTA, footer). Its "Interactive Dashboard Preview" bento
// (odometer, diagnostic health score, tire pressure, battery health) and
// "vehicle history preserved like fine leather" document-vault section
// are OBD-II telemetry and a document vault respectively — both
// explicitly out of scope per CLAUDE.md — and are omitted rather than
// reskinned, since there's no real feature behind them to preview.
// Copy elsewhere is rewritten to only claim what CarSage actually does
// (no invented pricing/trial/diagnostics claims).

import { Suspense, lazy, useEffect } from "react";
import { Link, useLocation } from "react-router-dom";
import BlueprintHero from "../components/BlueprintHero.jsx";
import { useAuthStatus } from "../auth/useAuth.js";
import { ArrowRight } from "../components/icons.jsx";
import { rich, t } from "../i18n/index.js";

// Everything below the hero is its own chunk (see LandingSections.jsx).
const LandingSections = lazy(() => import("./LandingSections.jsx"));

/**
 * Landing screen: hero, feature highlights, a reassurance strip, a
 * closing call-to-action, and a footer. The primary CTA adapts to
 * whether a visitor is signed in, using the same useAuthStatus() check as
 * the header. Signed out, both buttons go to Sign Up: "Add your car" in the
 * hero and "Create your free account" in the closing banner. Signed in, both
 * say "Go to Dashboard" and go to the Dashboard. While the session is still
 * loading there is no CTA (so a signed-in visitor never sees a sign-up
 * button flash).
 * @returns {JSX.Element}
 */
function LandingPage() {
  const { status } = useAuthStatus();
  const { hash } = useLocation();

  // The header's "Features" / "How it works" links (and the hero button)
  // navigate to a #hash; scroll the matching section into view, including
  // when arriving from another screen. Optional-called because jsdom (tests)
  // has no scrollIntoView.
  useEffect(() => {
    if (!hash) return;
    document.getElementById(hash.slice(1))?.scrollIntoView?.({ behavior: "smooth" });
  }, [hash]);

  // `label` is the hero button, `closingLabel` the banner at the bottom (LandingSections).
  const primaryCta = {
    signedIn: { to: "/dashboard", label: t("Go to Dashboard"), closingLabel: t("Go to Dashboard") },
    signedOut: { to: "/signup", label: t("Add your car"), closingLabel: t("Create your free account") },
    loading: null,
  }[status];

  return (
    <div className="landing-page">
      {/* Blueprint remodel: the wide landing hero (the cutaway sedan). Its headline is the page's only h1. */}
      <BlueprintHero art="01-landing" heading={<>{rich("Know your costs. <0>Stay ahead of repairs.</0>", <em />)}</>}>
        <div className="bp-hero__actions landing-hero">
          {primaryCta && (
            <Link className="bp-button" to={primaryCta.to}>
              {primaryCta.label} <ArrowRight size={18} />
            </Link>
          )}
          <Link className="bp-hero__link" to={{ hash: "#how-it-works" }}>
            {t("See how it works")}
          </Link>
        </div>
      </BlueprintHero>

      <Suspense fallback={<div className="landing-sections-placeholder" aria-hidden="true" />}>
        <LandingSections primaryCta={primaryCta} />
      </Suspense>
    </div>
  );
}

export default LandingPage;
