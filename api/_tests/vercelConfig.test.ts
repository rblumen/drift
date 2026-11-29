// vercel.ts: the CSP follows VITE_SUPABASE_URL; everything else is fixed.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VercelConfig } from '@vercel/config/v1';

const PRE_V1_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; " +
  "connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'none'";

async function load(supabaseUrl: string | undefined): Promise<VercelConfig> {
  vi.resetModules();
  vi.stubEnv('VITE_SUPABASE_URL', supabaseUrl ?? '');
  return (await import('../../vercel')).config;
}

const header = (cfg: VercelConfig, key: string) =>
  (cfg.headers?.[0] as { headers: { key: string; value: string }[] }).headers.find(h => h.key === key)?.value;

describe('vercel.ts', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('keeps the pre-v1 CSP when VITE_SUPABASE_URL is unset', async () => {
    expect(header(await load(undefined), 'Content-Security-Policy')).toBe(PRE_V1_CSP);
  });

  it("adds the deployment's Supabase host to connect-src only", async () => {
    const csp = header(await load('https://stagingref123.supabase.co'), 'Content-Security-Policy')!;
    expect(csp).toBe(PRE_V1_CSP.replace(
      "connect-src 'self'",
      "connect-src 'self' https://stagingref123.supabase.co wss://stagingref123.supabase.co",
    ));
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('fails the build on a Supabase URL of the wrong shape', async () => {
    for (const bad of ['not a url', 'http://x.supabase.co', 'https://evil.example.com', 'https://x.supabase.co:8443', 'https://a.b.supabase.co']) {
      await expect(load(bad), bad).rejects.toThrow(/VITE_SUPABASE_URL/);
    }
  });

  it('keeps the other headers, rewrite, cron, region, and build env', async () => {
    const cfg = await load(undefined);
    expect(header(cfg, 'X-Content-Type-Options')).toBe('nosniff');
    expect(header(cfg, 'Referrer-Policy')).toBe('no-referrer');
    expect(header(cfg, 'Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
    expect(cfg.rewrites).toEqual([{ source: '/((?!api/).*)', destination: '/index.html' }]);
    expect(cfg.crons).toEqual([{ path: '/api/v1/health', schedule: '0 9 * * *' }]);
    expect(cfg.regions).toEqual(['iad1']);
    expect(cfg.build?.env).toEqual({ VITE_GIT_SHA: '$VERCEL_GIT_COMMIT_SHA' });
  });

  it('the SPA rewrite pattern excludes api/ and nothing else', () => {
    const re = /^\/((?!api\/).*)$/;
    expect(re.test('/')).toBe(true);
    expect(re.test('/settings')).toBe(true);
    expect(re.test('/apiary')).toBe(true);
    expect(re.test('/api/v1/health')).toBe(false);
  });
});
