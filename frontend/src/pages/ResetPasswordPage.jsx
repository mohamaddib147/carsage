// Set New Password screen (professional-polish pass, no Jira task) —
// where a "forgot password" email link lands (AuthContext.resetPasswordForEmail's
// redirectTo). Supabase's detectSessionInUrl (on by default) reads the
// recovery token in the URL and signs the browser into a short-lived
// recovery session before this page even mounts, the same mechanism the
// Google OAuth redirect already relies on — so useAuth().user is already
// set here, and updatePassword() just needs to call supabase.auth.updateUser.
// Not wrapped in <ProtectedRoute>: on a slow connection the recovery
// session may still be hydrating on first render, and ProtectedRoute would
// redirect to /login before it finishes instead of waiting it out.
// Blueprint remodel: the card sits in the account hero (its h1 and artwork), so the card title is an h2.

import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../auth/useAuth.js";
import BlueprintHero from "../components/BlueprintHero.jsx";
import Logo from "../components/Logo.jsx";
import { LIMITS, describeAuthError } from "../lib/limits.js";
import { ArrowRight } from "../components/icons.jsx";
import { t } from "../i18n/index.js";

/**
 * Lets someone who followed a password-reset email link set a new password.
 * @returns {JSX.Element}
 */
function ResetPasswordPage() {
  const navigate = useNavigate();
  const { user, loading, updatePassword } = useAuth();

  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  /** @param {import('react').FormEvent} event */
  async function handleSubmit(event) {
    event.preventDefault();
    setError("");

    if (password.length < LIMITS.PASSWORD_MIN) {
      setError(t`Password must be at least ${LIMITS.PASSWORD_MIN} characters.`);
      return;
    }
    if (password !== confirmPassword) {
      setError(t("Passwords don't match."));
      return;
    }

    setSubmitting(true);
    try {
      const { error: authError } = await updatePassword(password);
      if (authError) {
        setError(describeAuthError(authError));
        return;
      }
      setDone(true);
      setTimeout(() => navigate("/dashboard", { replace: true }), 1500);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <BlueprintHero
      art="13-reset-password"
      aside={
      <div className="auth-card">
        <div className="auth-card__badge" aria-hidden="true">
          <Logo mark />
        </div>

        <h2 className="auth-card__title">{t("Set a new password")}</h2>

        {loading ? (
          <p className="auth-card__subtitle">{t("Loading...")}</p>
        ) : !user ? (
          <>
            <p className="auth-card__subtitle">
              {t("This reset link has expired or was already used. Request a new one from the Log In page.")}
            </p>
            {/* CAR-73: a way forward instead of a dead end. "Request a new link"
                opens Log In on its "Forgot password?" form. */}
            <div className="auth-card__actions">
              <Link className="btn-primary" to="/login">
                {t("Back to Log In")}
              </Link>
              <Link className="btn-secondary" to="/login" state={{ mode: "forgot" }}>
                {t("Request a new link")}
              </Link>
            </div>
          </>
        ) : done ? (
          <p role="status" className="auth-form__info">
            {t("Password updated. Taking you to your dashboard...")}
          </p>
        ) : (
          <form onSubmit={handleSubmit} noValidate className="auth-card__form">
            <div className="form-field">
              <label htmlFor="newPassword">{t("New password")}</label>
              <div className="auth-card__password-row">
                <input
                  id="newPassword"
                  name="newPassword"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  placeholder={t`At least ${LIMITS.PASSWORD_MIN} characters`}
                  maxLength={LIMITS.PASSWORD_MAX}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
                <button
                  type="button"
                  className="auth-card__password-toggle"
                  onClick={() => setShowPassword((previous) => !previous)}
                  aria-label={showPassword ? t("Hide password") : t("Show password")}
                  aria-pressed={showPassword}
                >
                  {showPassword ? t("Hide") : t("Show")}
                </button>
              </div>
            </div>
            <div className="form-field">
              <label htmlFor="confirmPassword">{t("Confirm new password")}</label>
              <input
                id="confirmPassword"
                name="confirmPassword"
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                maxLength={LIMITS.PASSWORD_MAX}
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
              />
            </div>

            {error && (
              <p role="alert" className="auth-form__error">
                {error}
              </p>
            )}

            <button className="btn-primary auth-card__submit" type="submit" disabled={submitting}>
              {t("Set new password")}
              <ArrowRight size={18} />
            </button>
          </form>
        )}
      </div>
      }
    />
  );
}

export default ResetPasswordPage;
