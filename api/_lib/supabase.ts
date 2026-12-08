// Per-request Supabase clients that use the publishable key (D17, D18).
//
// `userClient` carries the caller's access token, so Postgres sees the request as
// that user: RLS and the RPC role checks apply. Server code acts as the user by
// default; the secret-key client lives in supabaseAdmin.ts, which only an
// allowlist of files may import (CI-enforced, api/_tests/guards.test.ts).

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { env } from './env.js';
import { DB_OPTIONS, timeoutFetch } from './timeoutFetch.js';

/** No session storage, refresh, or URL parsing: these clients live for one request. */
export const SERVER_AUTH_OPTIONS = {
  persistSession: false,
  autoRefreshToken: false,
  detectSessionInUrl: false,
} as const;

/** A client acting as the caller. Create one per request; never cache or share it. */
export function userClient(accessToken: string): SupabaseClient {
  return createClient(env.supabaseUrl(), env.supabasePublishableKey(), {
    auth: SERVER_AUTH_OPTIONS,
    db: DB_OPTIONS,
    global: { fetch: timeoutFetch, headers: { Authorization: `Bearer ${accessToken}` } },
  });
}

/** A client with no user (the `anon` role), for public RPCs such as `health_ping`. */
export function anonClient(): SupabaseClient {
  return createClient(env.supabaseUrl(), env.supabasePublishableKey(), {
    auth: SERVER_AUTH_OPTIONS,
    db: DB_OPTIONS,
    global: { fetch: timeoutFetch },
  });
}
