// Where a successful log-in sends the user, and (CAR-71) where a signed-in
// visit to /login or /signup goes: back to the protected screen that sent
// them to log in (with its query and hash), else the Dashboard. That "from"
// screen is router state set by <ProtectedRoute>, never a URL parameter, but it
// is still checked so it can only ever name a path inside this app.

const DEFAULT_DESTINATION = "/dashboard";

// The two screens that redirect a signed-in user; returning to them would loop.
const AUTH_PATHS = ["/login", "/signup"];

// What supabase-js reads as a sign-in reply (a cancelled Google log-in, say): never put one back in the address bar.
const AUTH_REPLY_PARAMS = ["access_token", "error", "error_code", "error_description"];

/**
 * Returns `path` (query and hash included) if it is a safe in-app path, otherwise the Dashboard.
 * Safe means: a string starting with exactly one slash, with no "//"
 * anywhere, no backslash ("/\host" is another site to a browser), no
 * control characters, not /login or /signup themselves, and no sign-in reply
 * in the query or hash.
 * @param {unknown} path
 * @returns {string}
 */
export function safeReturnPath(path) {
  if (typeof path !== "string" || !path.startsWith("/")) return DEFAULT_DESTINATION;
  // eslint-disable-next-line no-control-regex
  if (path.includes("//") || /[\\\u0000-\u001f\u007f]/.test(path)) return DEFAULT_DESTINATION;
  const [pathname, ...params] = path.split(/[?#]/);
  if (AUTH_PATHS.includes(pathname.replace(/\/+$/, "").toLowerCase())) return DEFAULT_DESTINATION;
  const query = new URLSearchParams(params.join("&"));
  if (AUTH_REPLY_PARAMS.some((name) => query.has(name))) return DEFAULT_DESTINATION;
  return path;
}

/**
 * The destination after logging in, read from the router location.
 * @param {{ state?: { from?: { pathname?: unknown, search?: unknown, hash?: unknown } } } | null | undefined} location
 * @returns {string}
 */
export function loginDestination(location) {
  const { pathname, search = "", hash = "" } = location?.state?.from ?? {};
  // Checked as one string: "/" and "/evil.example" are each harmless, joined they are another site.
  return safeReturnPath(`${pathname}${search}${hash}`);
}
