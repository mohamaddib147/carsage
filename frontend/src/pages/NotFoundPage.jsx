// Fallback screen for any route that doesn't match one of the defined
// screens. CAR-73: one primary way out that fits who is looking: the
// Dashboard when signed in, the Landing page when signed out. While the
// session is still being restored an invisible stand-in holds the button's
// place, so neither the wrong button nor a jump ever shows.
// Blueprint remodel: the "not-found" hero (broken road artwork) with the button under its copy, no content panel.

import { Link } from "react-router-dom";
import { useAuthStatus } from "../auth/useAuth.js";
import BlueprintHero from "../components/BlueprintHero.jsx";
import { ArrowRight } from "../components/icons.jsx";
import { t } from "../i18n/index.js";

/**
 * 404 fallback page.
 * @returns {JSX.Element}
 */
function NotFoundPage() {
  const { status } = useAuthStatus();
  return (
    <BlueprintHero art="16-404">
      <div className="bp-hero__actions">
        {status === "signedIn" ? (
          <Link className="bp-button" to="/dashboard">
            {t("Go to Dashboard")} <ArrowRight size={18} />
          </Link>
        ) : status === "signedOut" ? (
          <Link className="bp-button" to="/">
            {t("Back to home")} <ArrowRight size={18} />
          </Link>
        ) : (
          <span className="bp-button" aria-hidden="true" style={{ visibility: "hidden" }}>
            {t("Go to Dashboard")}
          </span>
        )}
      </div>
    </BlueprintHero>
  );
}

export default NotFoundPage;
