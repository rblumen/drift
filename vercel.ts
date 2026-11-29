// Vercel project configuration (replaces vercel.json; the two can't coexist).
//
// TypeScript so the CSP can follow the deployment's Supabase project: previews
// use the staging project and production the prod project (D19), and
// `connect-src` must name exactly that host (spec-account-linking §8). Vercel
// compiles this file at build time with the deployment's environment variables
// in `process.env`. With VITE_SUPABASE_URL unset (local and guest-only builds),
// the CSP is exactly the pre-v1 policy.
//
// Kept self-contained on purpose: one `config` export (Vercel's loader may treat
// other named exports as config keys) and no relative imports. Tested by
// api/_tests/vercelConfig.test.ts.

import type { VercelConfig } from '@vercel/config/v1';

/** Hosted Supabase project hosts only: `<ref>.supabase.co`. */
const SUPABASE_HOST = /^[a-z0-9]{1,63}\.supabase\.co$/;

/** The Supabase host, or null when unset. A value that is set but isn't
 *  `https://<ref>.supabase.co` fails the build rather than shipping a CSP that
 *  blocks sign-in or names an unexpected host. */
function supabaseHost(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('vercel.ts: VITE_SUPABASE_URL is not a valid URL');
  }
  if (url.protocol !== 'https:' || url.port !== '' || !SUPABASE_HOST.test(url.hostname)) {
    throw new Error('vercel.ts: VITE_SUPABASE_URL must be https://<project>.supabase.co');
  }
  return url.hostname;
}

const host = supabaseHost(process.env.VITE_SUPABASE_URL);
const connectSrc = host ? `'self' https://${host} wss://${host}` : "'self'";

const csp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self'",
  "font-src 'self'",
  `connect-src ${connectSrc}`,
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ');

export const config: VercelConfig = {
  // Co-located with Supabase East US (D2, §6.2; runbook §5.3).
  regions: ['iad1'],

  build: {
    env: {
      VITE_GIT_SHA: '$VERCEL_GIT_COMMIT_SHA',
    },
  },

  // SPA fallback for everything except the API (§6.2).
  rewrites: [{ source: '/((?!api/).*)', destination: '/index.html' }],

  // Hobby allows one run a day, fired somewhere within the hour. The health
  // route's DB ping keeps the free Supabase project from pausing.
  crons: [{ path: '/api/v1/health', schedule: '0 9 * * *' }],

  headers: [
    {
      source: '/(.*)',
      headers: [
        { key: 'Content-Security-Policy', value: "default-src 'self'" }, // PROBE
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'no-referrer' },
        {
          key: 'Permissions-Policy',
          value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
        },
      ],
    },
  ],
};
