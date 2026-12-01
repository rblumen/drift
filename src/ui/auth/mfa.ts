// TOTP helpers for the auth pages (#272, spec §5.1 and D5). Type-only import of
// supabase-js: the library itself loads only through getSupabase().

import type { SupabaseClient } from '@supabase/supabase-js';

/** The one host served by the production Supabase project. */
export const PRODUCTION_HOST = 'drift.bayleaflabs.com';

/**
 * The name an authenticator app shows for this account. Without one, Supabase
 * uses the Site URL's host ("localhost" on staging). Previews and local dev use
 * the staging project, so anything but the production host is labelled
 * staging, the same way staging emails are.
 */
export function totpIssuer(hostname: string = window.location.hostname): string {
  return hostname === PRODUCTION_HOST ? 'Drift' : '[staging] Drift';
}

/**
 * The verified TOTP factor to challenge when this session still needs a second
 * step (signed in at aal1, and the user has an authenticator app, so aal2 is
 * possible). Null when no code is needed. Throws if Supabase can't say, so a
 * caller never skips the code because of an error.
 */
export async function pendingTotpFactor(client: SupabaseClient): Promise<string | null> {
  const { data, error } = await client.auth.mfa.getAuthenticatorAssuranceLevel();
  if (error) throw error;
  if (!(data.currentLevel === 'aal1' && data.nextLevel === 'aal2')) return null;
  const factors = await client.auth.mfa.listFactors();
  if (factors.error) throw factors.error;
  const totp = factors.data.totp.find(f => f.status === 'verified');
  // aal2 is reachable but not through a factor this app offers: stop rather
  // than let the session through at aal1.
  if (!totp) throw Object.assign(new Error('No authenticator app factor'), { code: 'mfa_factor_not_found' });
  return totp.id;
}
