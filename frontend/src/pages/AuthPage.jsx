// Sign Up / Log In screen — combined auth entry point per the wireframes.
// Handles both modes with one form, wired to Supabase Auth via useAuth().
// Blueprint remodel: the card sits in the account hero (BlueprintHero "aside"), whose h1 and artwork follow the
// mode (login, signup, forgot password); the card's own title is an h2. Card layout from the earlier Stitch
// reference: segmented Sign Up/Log In tab switcher, filled rounded inputs. Out-of-scope elements from that reference (VIN quick-add,
// marketing/trust footer) are intentionally omitted.
// Mentor feedback (no Jira task): adds a "Continue with Google" option —
// Apple/"Sign in with Apple" is left out for now, since it needs a paid
// Apple Developer account and extra setup before it can even work.

import { useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../auth/useAuth.js";
import BlueprintHero from "../components/BlueprintHero.jsx";
import Logo from "../components/Logo.jsx";
import { loginDestination } from "../auth/loginDestination.js";
import { LIMITS, describeAuthError } from "../lib/limits.js";
import { ArrowRight } from "../components/icons.jsx";
import { rich, t } from "../i18n/index.js";

/** The standard multi-color Google "G" mark, per Google's own Sign In
 * branding guidelines (developers.google.com/identity/branding-guidelines)
 * — required to be used as-is for a "Sign in with Google" button, unlike
 * a car manufacturer's logo (see theme/BrandBadge.jsx's own note), which
 * Google doesn't authorize third parties to use as their own branding. */
function GoogleLogo() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.259h2.908c1.702-1.567 2.684-3.874 2.684-6.615z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z"
      />
      <path
        fill="#FBBC05"
        d="M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.042l3.007-2.332z"
      />
      <path
        fill="#EA4335"
        d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58z"
      />
    </svg>
  );
}

/**
 * Combined Sign Up / Log In screen. Mode is determined by the route
 * (/signup vs /login); submitting calls Supabase Auth and either
 * redirects on success or shows a clear error message.
 * @returns {JSX.Element}
 */
function AuthPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const { logoutUnconfirmed, signUp, signIn, signInWithGoogle, resetPasswordForEmail } = useAuth();

  const isSignUp = location.pathname === "/signup";
  // For the links between Sign Up and Log In: both lead to the same return page, and neither leaves an old entry
  // naming it in the history. Only `from`: the "forgot" mode in the state must not follow.
  const switchForm = { replace: true, state: { from: location.state?.from } };
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [infoMessage, setInfoMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [googleSubmitting, setGoogleSubmitting] = useState(false);
  // "auth" is the normal Sign Up / Log In form; "forgot" swaps in a
  // one-field "email a reset link" form (login mode only). CAR-73: the expired
  // reset-link page opens Log In straight on it, via router state (not a URL
  // parameter).
  const [mode, setMode] = useState(!isSignUp && location.state?.mode === "forgot" ? "forgot" : "auth");

  /** Starts the Google redirect. Works the same for both Sign Up and Log
   * In — Supabase creates the account on first sign-in, same as any other
   * new user, so there's nothing mode-specific to do here. */
  async function handleGoogleClick() {
    setError("");
    setGoogleSubmitting(true);
    try {
      const { error: authError } = await signInWithGoogle();
      if (authError) {
        setError(describeAuthError(authError));
        setGoogleSubmitting(false);
      }
      // On success the page is about to navigate away to Google, so
      // there's nothing left to reset here.
    } catch {
      setError(t("Could not start Google sign-in. Please try again."));
      setGoogleSubmitting(false);
    }
  }

  /** @param {import('react').FormEvent} event */
  async function handleForgotPasswordSubmit(event) {
    event.preventDefault();
    setError("");
    setInfoMessage("");

    if (!email.trim()) {
      setError(t("Enter your email address."));
      return;
    }

    setSubmitting(true);
    try {
      const { error: authError } = await resetPasswordForEmail(email.trim());
      if (authError) {
        setError(describeAuthError(authError));
        return;
      }
      // Never confirms whether the address has an account (GoTrue itself
      // doesn't reveal this), so the message is deliberately non-committal.
      setInfoMessage(t("If that email has an account, a reset link is on its way."));
    } finally {
      setSubmitting(false);
    }
  }

  /** @param {import('react').FormEvent} event */
  async function handleSubmit(event) {
    event.preventDefault();
    setError("");
    setInfoMessage("");

    if (!email.trim() || !password) {
      setError(t("Email and password are required."));
      return;
    }
    // Supabase Auth enforces the same minimum on the server; catching it here
    // just saves a round trip. (Not applied to Log In: an existing account
    // must always be able to try its own password.)
    if (isSignUp && password.length < LIMITS.PASSWORD_MIN) {
      setError(t`Password must be at least ${LIMITS.PASSWORD_MIN} characters.`);
      return;
    }

    setSubmitting(true);
    try {
      const { data, error: authError } = isSignUp
        ? await signUp(email.trim(), password)
        : await signIn(email.trim(), password);

      if (authError) {
        // Supabase's raw wording can be technical (e.g. "Database error
        // saving new user"), so only known user-meant messages are passed on.
        setError(describeAuthError(authError));
        return;
      }

      if (isSignUp && !data.session) {
        // Email confirmation is required before the account can log in.
        setInfoMessage(
          t("Account created. Check your email to confirm it before logging in."),
        );
        return;
      }

      navigate(loginDestination(location), { replace: true });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <BlueprintHero
      art={mode === "forgot" ? "12-forgot-password" : isSignUp ? "11-signup" : "10-login"}
      aside={
      <div className="auth-card">
        <div className="auth-card__badge" aria-hidden="true">
          <Logo mark />
        </div>

        <div className="auth-tabs">
          <Link
            to="/signup"
            {...switchForm}
            className={`auth-tabs__tab${isSignUp ? " active" : ""}`}
            onClick={() => {
              setMode("auth");
              setError("");
              setInfoMessage("");
            }}
          >
            {t("Sign Up")}
          </Link>
          <Link
            to="/login"
            {...switchForm}
            className={`auth-tabs__tab${!isSignUp ? " active" : ""}`}
            onClick={() => {
              setMode("auth");
              setError("");
              setInfoMessage("");
            }}
          >
            {t("Log In")}
          </Link>
        </div>

        {mode === "forgot" ? (
          <>
            <h2 className="auth-card__title">{t("Reset your password")}</h2>
            <p className="auth-card__subtitle">
              {t("Enter your account email and we'll send you a link to set a new password.")}
            </p>

            <form onSubmit={handleForgotPasswordSubmit} noValidate className="auth-card__form">
              <div className="form-field">
                <label htmlFor="forgotEmail">{t("Email")}</label>
                <input
                  id="forgotEmail"
                  name="email"
                  type="email"
                  autoComplete="email"
                  maxLength={LIMITS.EMAIL}
                  placeholder={t("e.g. you@example.com")}
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </div>

              {error && (
                <p role="alert" className="auth-form__error">
                  {error}
                </p>
              )}
              {infoMessage && (
                <p role="status" className="auth-form__info">
                  {infoMessage}
                </p>
              )}

              <button className="btn-primary auth-card__submit" type="submit" disabled={submitting}>
                {t("Send reset link")}
                <ArrowRight size={18} />
              </button>
            </form>

            <p className="auth-card__switch">
              <button
                type="button"
                className="auth-card__link-btn"
                onClick={() => {
                  setMode("auth");
                  setError("");
                  setInfoMessage("");
                }}
              >
                {t("Back to Log In")}
              </button>
            </p>
          </>
        ) : (
          <>
            <h2 className="auth-card__title">{isSignUp ? t("Sign Up") : t("Log In")}</h2>
            <p className="auth-card__subtitle">
              {isSignUp
                ? t("Create your free account to start tracking your cars.")
                : t("Welcome back. Log in to see your cars.")}
            </p>

            {logoutUnconfirmed && !isSignUp && (
              <p role="alert" className="auth-form__info">
                {t("You are logged out on this device. We couldn't confirm it with our server, so your other devices may still be logged in.")}
              </p>
            )}

            <button
              type="button"
              className="auth-card__google-btn"
              onClick={handleGoogleClick}
              disabled={googleSubmitting || submitting}
            >
              <GoogleLogo />
              {googleSubmitting ? t("Redirecting...") : t("Continue with Google")}
            </button>

            <div className="auth-card__divider">
              <span>{t("or")}</span>
            </div>

            <form onSubmit={handleSubmit} noValidate className="auth-card__form">
              <div className="form-field">
                <label htmlFor="email">{t("Email")}</label>
                <input
                  id="email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  maxLength={LIMITS.EMAIL}
                  placeholder={t("e.g. you@example.com")}
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </div>
              <div className="form-field">
                <div className="form-field__label-row">
                  <label htmlFor="password">{t("Password")}</label>
                  {!isSignUp && (
                    <button
                      type="button"
                      className="auth-card__link-btn"
                      onClick={() => {
                        setMode("forgot");
                        setError("");
                        setInfoMessage("");
                      }}
                    >
                      {t("Forgot password?")}
                    </button>
                  )}
                </div>
                <div className="auth-card__password-row">
                  <input
                    id="password"
                    name="password"
                    type={showPassword ? "text" : "password"}
                    autoComplete={isSignUp ? "new-password" : "current-password"}
                    placeholder={isSignUp ? t`At least ${LIMITS.PASSWORD_MIN} characters` : t("Your password")}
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

              {error && (
                <p role="alert" className="auth-form__error">
                  {error}
                </p>
              )}
              {infoMessage && (
                <p role="status" className="auth-form__info">
                  {infoMessage}
                </p>
              )}

              <button className="btn-primary auth-card__submit" type="submit" disabled={submitting}>
                {isSignUp ? t("Sign Up") : t("Log In")}
                <ArrowRight size={18} />
              </button>
            </form>

            <p className="auth-card__switch">
              {isSignUp ? (
                <>
                  {rich("Already have an account? <0>Log In</0>", <Link to="/login" {...switchForm} />)}
                </>
              ) : (
                <>
                  {rich("Need an account? <0>Sign Up</0>", <Link to="/signup" {...switchForm} />)}
                </>
              )}
            </p>
          </>
        )}
      </div>
      }
    />
  );
}

export default AuthPage;
