// The secret-key Supabase client. It bypasses RLS, so it is for the D18 list only:
// synced brokerage writes (brokerageWriter.ts), `snaptrade_users`, `waitlist`, rate
// limits, profile deletion, and the alert cron.
//
// Only the files in ADMIN_IMPORT_ALLOWLIST (api/_tests/guards.test.ts) may import
// this module; CI fails otherwise. Add a file there only with a D18 reason.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { env } from './env.js';
import { DB_OPTIONS, timeoutFetch } from './timeoutFetch.js';

let cached: SupabaseClient | null = null;

/** The admin client, created once per function instance. It holds no user
 *  session, so sharing it across requests leaks nothing between users. */
export function supabaseAdmin(): SupabaseClient {
  cached ??= createClient(env.supabaseUrl(), env.supabaseSecretKey(), {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    db: DB_OPTIONS,
    global: { fetch: timeoutFetch },
  });
  return cached;
}
