// Build-time CSP narrowing for the deployment's Supabase project (spec §8).
//
// vercel.json can't vary headers per environment, so its CSP header allows
// `*.supabase.co`. Vite then writes a second policy into index.html as a
// <meta http-equiv> tag naming exactly this build's Supabase host (staging for
// previews, prod for production; D19). Browsers enforce every policy present,
// so the effective connect-src is the intersection: 'self' plus this one host.
// With VITE_SUPABASE_URL unset (local and guest-only builds) the meta policy is
// connect-src 'self', the pre-v1 rule.
//
// No imports: vite.config.ts loads this, and api/_tests covers it.

/** Hosted Supabase project hosts only: `<ref>.supabase.co`. */
const SUPABASE_HOST = /^[a-z0-9]{1,63}\.supabase\.co$/;

/** The Supabase host, or null when unset. A value that is set but isn't
 *  `https://<ref>.supabase.co` fails the build rather than shipping a CSP that
 *  blocks sign-in or names an unexpected host. */
export function supabaseHost(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('supabaseCsp: VITE_SUPABASE_URL is not a valid URL');
  }
  if (url.protocol !== 'https:' || url.port !== '' || !SUPABASE_HOST.test(url.hostname)) {
    throw new Error('supabaseCsp: VITE_SUPABASE_URL must be https://<project>.supabase.co');
  }
  return url.hostname;
}

/** The connect-src policy for the <meta> tag. */
export function connectSrcPolicy(raw: string | undefined): string {
  const host = supabaseHost(raw);
  return host ? `connect-src 'self' https://${host} wss://${host}` : "connect-src 'self'";
}
