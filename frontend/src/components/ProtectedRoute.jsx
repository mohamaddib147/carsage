// Guards a route: redirects logged-out users to /login, preserving where
// they were headed so login can send them back (not after Log Out: the next
// person to log in starts on the Dashboard). While the initial session
// check is still in flight it shows the page-shaped loading skeleton (CAR-74;
// it used to render nothing, so the footer painted at the top of an empty page
// and then jumped), never the protected page and never a redirect. The skeleton
// also stays up under a signed-out redirect while the Log In screen downloads:
// React Router runs that navigation as a transition, which keeps the old screen
// on show, and the old screen was an empty <Navigate> (footer jumped to the top).

import { Navigate, useLocation } from "react-router-dom";
import { useAuth } from "../auth/useAuth.js";
import RouteLoading from "./RouteLoading.jsx";

/**
 * Renders `children` only when a user is logged in; otherwise redirects to /login.
 * @param {{ children: import('react').ReactNode }} props
 * @returns {JSX.Element}
 */
function ProtectedRoute({ children }) {
  const { user, loading, loggedOut } = useAuth();
  const location = useLocation();

  if (loading) {
    return <RouteLoading />;
  }

  if (!user) {
    return (
      <>
        <RouteLoading />
        <Navigate to="/login" state={loggedOut ? null : { from: location }} replace />
      </>
    );
  }

  return children;
}

export default ProtectedRoute;
