// Typed, lazy access to the server's environment variables (spec-account-linking
// §8; names are the plan of record in docs/v1/runbook-m3-setup.md §5.5).
//
// Nothing is read at import time: a function that never needs a variable never
// fails for its absence, and tests can set process.env per case. Errors name the
// missing variable, never a value.

/** Every variable server code may read. VITE_ names are the two browser-safe ones;
 *  the server reuses VITE_SUPABASE_PUBLISHABLE_KEY at runtime rather than adding a
 *  duplicate server-only copy of a value that is public anyway. */
export type EnvName =
  | 'SUPABASE_URL'
  | 'SUPABASE_SECRET_KEY'
  | 'VITE_SUPABASE_PUBLISHABLE_KEY'
  | 'DRIFT_ENV'
  | 'RESEND_API_KEY'
  | 'SENTRY_DSN'
  | 'TICKER_REF_KEY'
  | 'TOKEN_ENC_KEYS'
  | 'CRON_SECRET'
  | 'SNAPTRADE_MODE'
  | 'SNAPTRADE_CLIENT_ID'
  | 'SNAPTRADE_CONSUMER_KEY'
  | 'SNAPTRADE_PERSONAL_OWNER'
  | 'VERCEL_GIT_COMMIT_SHA';

/** Server-only names: must never appear in the browser bundle (CI scans dist/). */
export const SERVER_ONLY_ENV_NAMES = [
  'SUPABASE_URL',
  'SUPABASE_SECRET_KEY',
  'DRIFT_ENV',
  'RESEND_API_KEY',
  'SENTRY_DSN',
  'TICKER_REF_KEY',
  'TOKEN_ENC_KEYS',
  'CRON_SECRET',
  'SNAPTRADE_MODE',
  'SNAPTRADE_CLIENT_ID',
  'SNAPTRADE_CONSUMER_KEY',
  'SNAPTRADE_PERSONAL_OWNER',
] as const satisfies readonly EnvName[];

export class MissingEnvError extends Error {
  readonly code = 'config_missing';
  constructor(readonly variable: EnvName) {
    super(`Missing required environment variable ${variable}`);
    this.name = 'MissingEnvError';
  }
}

/** The variable's value, or undefined when unset or blank. */
export function optionalEnv(name: EnvName): string | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** The variable's value; throws MissingEnvError (naming it) when unset or blank. */
export function requireEnv(name: EnvName): string {
  const value = optionalEnv(name);
  if (value === undefined) throw new MissingEnvError(name);
  return value;
}

const stripTrailingSlash = (url: string) => url.replace(/\/+$/, '');

export const env = {
  /** Supabase project URL, e.g. https://<ref>.supabase.co (no trailing slash). */
  supabaseUrl: () => stripTrailingSlash(requireEnv('SUPABASE_URL')),
  /** `sb_publishable_…`: safe to share; used for the health ping and user clients. */
  supabasePublishableKey: () => requireEnv('VITE_SUPABASE_PUBLISHABLE_KEY'),
  /** Optional variant for places that work without it (JWKS `apikey` header). */
  supabasePublishableKeyOptional: () => optionalEnv('VITE_SUPABASE_PUBLISHABLE_KEY'),
  /** `sb_secret_…`: only supabaseAdmin.ts reads this. */
  supabaseSecretKey: () => requireEnv('SUPABASE_SECRET_KEY'),
  /** `staging` | `production`; undefined locally. */
  driftEnv: () => optionalEnv('DRIFT_ENV'),
  /** Resend API key, for the server's own emails (spec §7). Unset: none are sent. */
  resendApiKey: () => optionalEnv('RESEND_API_KEY'),
  sentryDsn: () => optionalEnv('SENTRY_DSN'),
  tickerRefKey: () => requireEnv('TICKER_REF_KEY'),
  tokenEncKeys: () => requireEnv('TOKEN_ENC_KEYS'),
  cronSecret: () => optionalEnv('CRON_SECRET'),
  /** `personal` (commercial is M9); unset means linking is off (previews, local). */
  snaptradeMode: () => optionalEnv('SNAPTRADE_MODE'),
  snaptradeClientId: () => requireEnv('SNAPTRADE_CLIENT_ID'),
  snaptradeConsumerKey: () => requireEnv('SNAPTRADE_CONSUMER_KEY'),
  /** Personal mode: the one Drift user ID that may link (spec §6.4). */
  snaptradePersonalOwner: () => optionalEnv('SNAPTRADE_PERSONAL_OWNER'),
  /** Short commit SHA of this deployment (Vercel system variable), or 'unknown'. */
  gitShaShort: () => optionalEnv('VERCEL_GIT_COMMIT_SHA')?.slice(0, 7) ?? 'unknown',
};
