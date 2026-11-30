/// <reference types="vite/client" />

declare const __APP_VERSION__: string;
declare const __COMMIT_SHA__: string;
declare const __IS_RELEASE__: boolean;

// The two Supabase VITE_ variables (spec-account-linking §8), plus one public UI flag. Unset in guest-only
// builds; src/sync/supabaseClient.ts treats that as "sign-in not available".
interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string;
  /** '1' lists Sign in on the landing page. Public and not secret; off during the alpha. */
  readonly VITE_SHOW_SIGN_IN?: string;
}
