// Holds the current Supabase auth session in React context so any
// component can read who's logged in, and exposes sign up / log in /
// Google sign-in / log out actions. Session persistence across page
// refresh is handled by supabase-js itself (it stores the session in
// localStorage); this context just re-hydrates from it on mount via
// getSession() — including after Google's OAuth redirect back to the
// app, which supabase-js also picks up automatically (detectSessionInUrl,
// on by default) and surfaces through this same onAuthStateChange
// listener, no separate handling needed here.

import { useEffect, useState } from "react";
import { supabase } from "../lib/supabaseClient.js";

import { AuthContext } from "./useAuth.js";

/** How long Log Out waits for the server before ending the session on this device anyway. */
const SIGN_OUT_TIMEOUT_MS = 5000;

/** Replies that mean the server no longer knows this session, so there is nothing left to log out. */
const SESSION_ALREADY_OVER = [400, 401, 403, 404];

/**
 * Provides auth state (session, user, loading) and auth actions
 * (signUp, signIn, signOut) to the component tree below it.
 * @param {{ children: import('react').ReactNode }} props
 * @returns {JSX.Element}
 */
export function AuthProvider({ children }) {
  const [session, setSession] = useState(null);
  const [loading, setLoading] = useState(true);
  // True after a logout the server never confirmed, until the next log in: the Log In screen says so.
  const [logoutUnconfirmed, setLogoutUnconfirmed] = useState(false);
  // True after Log Out in this tab, until the next log in or a reload: whoever logs in next must not be sent to the last user's page.
  const [loggedOut, setLoggedOut] = useState(false);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setLoading(false);
    });

    const { data: subscription } = supabase.auth.onAuthStateChange(
      (_event, newSession) => {
        setSession(newSession);
        if (newSession) {
          setLogoutUnconfirmed(false);
          setLoggedOut(false);
        }
      },
    );

    return () => subscription.subscription.unsubscribe();
  }, []);

  /**
   * Creates a new account. The `profiles` row is auto-created by the
   * `on_auth_user_created` DB trigger — nothing to do here beyond signUp.
   * @param {string} email
   * @param {string} password
   */
  async function signUp(email, password) {
    return supabase.auth.signUp({ email, password });
  }

  /** @param {string} email @param {string} password */
  async function signIn(email, password) {
    return supabase.auth.signInWithPassword({ email, password });
  }

  /**
   * Starts the Google OAuth sign-in/sign-up flow (mentor feedback, no Jira
   * task). Supabase redirects the whole page to Google and back — there's
   * no local session to return here, just the redirect itself; the caller
   * (AuthPage) only needs to surface an error if the redirect couldn't
   * even start (e.g. Google isn't configured as a provider yet). A first-
   * time Google sign-in still gets its `profiles` row from the same
   * `on_auth_user_created` trigger signUp() relies on — it reads
   * `auth.users.email`/`raw_user_meta_data`, which Supabase populates the
   * same way for an OAuth identity as for an email/password one.
   */
  async function signInWithGoogle() {
    return supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: `${window.location.origin}/dashboard` },
    });
  }

  /**
   * Asks the server to end the session, on every device. Does not touch the session stored here: supabase-js's own
   * signOut() clears it whenever its request ends, so a reply after the timeout would wipe the NEXT person's login.
   * @returns {Promise<Error | null>} what went wrong, if anything
   */
  async function endServerSession() {
    const { data, error } = await supabase.auth.getSession();
    if (!data.session) return error;
    return (await supabase.auth.admin.signOut(data.session.access_token)).error;
  }

  /**
   * Logs out: tells the server, then always ends the session on this device, even if the server fails or is too slow.
   * @returns {Promise<void>} resolves once this device is logged out
   */
  async function signOut() {
    const timeout = new Promise((resolve) => {
      setTimeout(resolve, SIGN_OUT_TIMEOUT_MS, new Error("Logout timed out"));
    });
    const error = await Promise.race([endServerSession().catch((failure) => failure), timeout]);
    setLogoutUnconfirmed(Boolean(error) && !SESSION_ALREADY_OVER.includes(error.status));
    // Set here, not earlier: a token refresh while waiting for the server would clear it again.
    setLoggedOut(true);
    await supabase.auth.storage.removeItem(supabase.auth.storageKey);
    // Nothing is stored now, so this makes no request: it only finishes the local cleanup and tells every tab.
    await supabase.auth.signOut();
  }

  /**
   * Sends a password-reset email (professional-polish pass, no Jira task).
   * Supabase's GoTrue never reveals whether the address has an account —
   * this resolves the same way either way, so the caller can't be used to
   * enumerate registered emails.
   * @param {string} email
   */
  async function resetPasswordForEmail(email) {
    return supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/reset-password`,
    });
  }

  /**
   * Sets a new password for the signed-in user. Only meaningful right after
   * following a reset-password email link, which signs the browser into a
   * short-lived recovery session (supabase-js's detectSessionInUrl picks
   * this up the same way it does a Google OAuth redirect).
   * @param {string} password
   */
  async function updatePassword(password) {
    return supabase.auth.updateUser({ password });
  }

  const value = {
    session,
    user: session?.user ?? null,
    loading,
    logoutUnconfirmed,
    loggedOut,
    signUp,
    signIn,
    signInWithGoogle,
    signOut,
    resetPasswordForEmail,
    updatePassword,
  };

  return (
    <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
  );
}
