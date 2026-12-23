// Configures the single Supabase client instance used throughout the
// frontend. The anon key is safe to expose in client code — RLS on every
// table enforces per-user access, so this key alone can't read/write
// another user's data.

import { createClient } from "@supabase/supabase-js";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    "Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY. Copy frontend/.env.example to frontend/.env and fill in the values.",
  );
}

/**
 * fetch, except that a logout request is cancelled after 5 seconds. Log Out stops waiting then, and one that reached
 * the server later would end every session of the user, including a new login.
 * @param {RequestInfo | URL} input
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
function fetchWithLogoutTimeout(input, init) {
  const isLogout = String(input).includes("/auth/v1/logout");
  return fetch(input, isLogout ? { ...init, signal: AbortSignal.timeout(5000) } : init);
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey, { global: { fetch: fetchWithLogoutTimeout } });
