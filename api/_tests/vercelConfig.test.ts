// vercel.json headers/routing, and the build-time <meta> CSP that narrows
// connect-src to the deployment's Supabase host (build/supabaseCsp.ts).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { connectSrcPolicy } from '../../build/supabaseCsp';

const ROOT = join(__dirname, '..', '..');

type Cfg = {
  regions: string[];
  rewrites: { source: string; destination: string }[];
  crons: { path: string; schedule: string }[];
  build: { env: Record<string, string> };
  headers: { source: string; headers: { key: string; value: string }[] }[];
};
const cfg = JSON.parse(readFileSync(join(ROOT, 'vercel.json'), 'utf8')) as Cfg;
const header = (key: string) => cfg.headers[0].headers.find(h => h.key === key)?.value;

const HEADER_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; " +
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co; object-src 'none'; base-uri 'self'; " +
  "frame-ancestors 'none'; form-action 'none'; manifest-src 'self'; worker-src 'self'";

describe('vercel.json', () => {
  it('sends the CSP header; connect-src allows only self and Supabase hosts', () => {
    expect(cfg.headers[0].source).toBe('/(.*)');
    expect(header('Content-Security-Policy')).toBe(HEADER_CSP);
  });

  it('keeps the other headers, rewrite, cron, region, and build env', () => {
    expect(header('X-Content-Type-Options')).toBe('nosniff');
    expect(header('Referrer-Policy')).toBe('no-referrer');
    expect(header('Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
    expect(cfg.rewrites).toEqual([{ source: '/((?!api/).*)', destination: '/index.html' }]);
    expect(cfg.crons).toEqual([
      { path: '/api/v1/health', schedule: '0 9 * * *' },
      // Weekdays at 22:00 UTC: after the US market close all year (5 pm EST, 6 pm EDT),
      // and once a day, which is all the Hobby plan allows.
      { path: '/api/v1/cron/alerts', schedule: '0 22 * * 1-5' },
      // Daily retry of profile deletions that didn't finish (spec §5.8).
      { path: '/api/v1/cron/deletions', schedule: '30 9 * * *' },
    ]);
    expect(cfg.regions).toEqual(['iad1']);
    expect(cfg.build.env).toEqual({ VITE_GIT_SHA: '$VERCEL_GIT_COMMIT_SHA' });
  });

  it('serves the service worker uncached and the manifest with its type (spec §5.10)', () => {
    const rule = (source: string) => cfg.headers.find(h => h.source === source)?.headers;
    expect(rule('/sw.js')).toEqual([{ key: 'Cache-Control', value: 'no-cache' }]);
    expect(rule('/manifest.webmanifest')).toEqual([{ key: 'Content-Type', value: 'application/manifest+json' }]);
    expect(cfg.headers.map(h => h.source)).toEqual(['/(.*)', '/sw.js', '/manifest.webmanifest']);
  });

  it('the SPA rewrite pattern excludes api/ and nothing else', () => {
    const re = /^\/((?!api\/).*)$/;
    expect(re.test('/')).toBe(true);
    expect(re.test('/settings')).toBe(true);
    expect(re.test('/apiary')).toBe(true);
    expect(re.test('/api/v1/health')).toBe(false);
  });
});

describe('build-time connect-src meta policy', () => {
  it("is connect-src 'self' when VITE_SUPABASE_URL is unset", () => {
    expect(connectSrcPolicy(undefined)).toBe("connect-src 'self'");
    expect(connectSrcPolicy('  ')).toBe("connect-src 'self'");
  });

  it("names exactly the deployment's Supabase host", () => {
    expect(connectSrcPolicy('https://stagingref123.supabase.co')).toBe(
      "connect-src 'self' https://stagingref123.supabase.co wss://stagingref123.supabase.co",
    );
  });

  it('fails the build on a Supabase URL of the wrong shape', () => {
    for (const bad of ['not a url', 'http://x.supabase.co', 'https://evil.example.com', 'https://x.supabase.co:8443', 'https://a.b.supabase.co']) {
      expect(() => connectSrcPolicy(bad), bad).toThrow(/VITE_SUPABASE_URL/);
    }
  });
});
