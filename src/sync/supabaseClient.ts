// The browser's Supabase client, loaded on demand (spec-account-linking §5.4, M4).
//
// Guest mode must load no Supabase code and make no Supabase requests, so this
// module never imports '@supabase/supabase-js' statically. getSupabase() pulls it
// in with a dynamic import the first time something asks for it: an auth route,
// or a page load that finds a stored session. Vite splits it into its own chunk.
// src/sync/guestBoundary.test.ts enforces both rules.
//
// Only the two browser-safe values are used: VITE_SUPABASE_URL and
// VITE_SUPABASE_PUBLISHABLE_KEY (spec §8).

import type { SupabaseClient } from '@supabase/supabase-js';

/** localStorage key for the auth session. Fixed (not Supabase's per-project
 *  default) so hasStoredSession() can check for it without loading the library. */
export const AUTH_STORAGE_KEY = 'drift-auth';

interface SupabaseBrowserConfig {
  url: string;
  publishableKey: string;
}

/** The build's Supabase settings, or null in a guest-only build (no env vars).
 *
 *  Each value is read by name. Passing `import.meta.env` whole makes the bundler
 *  copy every exposed variable into the page, and Vercel exposes its own
 *  (`VITE_VERCEL_*`: commit message, deployment ID, author) to a Vite build. */
function supabaseConfig(
  vars: { VITE_SUPABASE_URL?: string; VITE_SUPABASE_PUBLISHABLE_KEY?: string } = {
    VITE_SUPABASE_URL: import.meta.env.VITE_SUPABASE_URL,
    VITE_SUPABASE_PUBLISHABLE_KEY: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
  },
): SupabaseBrowserConfig | null {
  const url = vars.VITE_SUPABASE_URL?.trim();
  const publishableKey = vars.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!url || !publishableKey) return null;
  return { url, publishableKey };
}

/** True when this browser holds a saved session. Reads one localStorage key and
 *  loads nothing. Storage errors (private mode, blocked storage) mean "no". */
export function hasStoredSession(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): boolean {
  try {
    return storage?.getItem(AUTH_STORAGE_KEY) != null;
  } catch {
    return false;
  }
}

class SupabaseNotConfiguredError extends Error {
  readonly code = 'supabase_not_configured';
  constructor() {
    super('Sign-in is not available in this build.');
    this.name = 'SupabaseNotConfiguredError';
  }
}

let clientPromise: Promise<SupabaseClient> | null = null;

/** The shared client, created on first use. Rejects with
 *  SupabaseNotConfiguredError in a build without Supabase settings. */
export function getSupabase(): Promise<SupabaseClient> {
  if (clientPromise) return clientPromise;
  const config = supabaseConfig();
  if (!config) return Promise.reject(new SupabaseNotConfiguredError());
  clientPromise = import('@supabase/supabase-js').then(({ createClient }) =>
    createClient(config.url, config.publishableKey, {
      auth: {
        storageKey: AUTH_STORAGE_KEY,
        persistSession: true,
        autoRefreshToken: true,
        // Auth links are read once at startup by src/sync/urlScrub.ts and then
        // removed from the address bar; the confirm page exchanges them itself.
        detectSessionInUrl: false,
        flowType: 'pkce',
      },
    }),
  );
  clientPromise.catch(() => { clientPromise = null; });
  return clientPromise;
}
