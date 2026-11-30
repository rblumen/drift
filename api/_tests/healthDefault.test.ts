// The deployed health route end to end, with supabase-js mocked: it must ping via
// the PUBLISHABLE key, never the secret key.

import { afterEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn(async (_fn: string) => ({ data: null as unknown, error: null as unknown }));
const createClient = vi.fn((_url: string, _key: string, _opts?: unknown) => ({ rpc }));
vi.mock('@supabase/supabase-js', () => ({ createClient }));

describe('api/v1/health default export', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('pings health_ping() with the publishable key and reports env and sha', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://exampleproject.supabase.co');
    vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_test_only');
    vi.stubEnv('SUPABASE_SECRET_KEY', 'test-secret-key-must-not-be-used');
    vi.stubEnv('DRIFT_ENV', 'staging');
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', 'abcdef0123456789');
    vi.stubEnv('CRON_SECRET', 'cron-secret-for-tests-only');
    vi.stubEnv('SENTRY_DSN', '');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { default: route } = await import('../v1/health.js');
    const res = await route.fetch(new Request('https://example.test/api/v1/health', {
      headers: { Authorization: 'Bearer cron-secret-for-tests-only' },
    }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, env: 'staging', sha: 'abcdef0', db: 'ok', auth: 'cron' });
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(createClient.mock.calls[0][0]).toBe('https://exampleproject.supabase.co');
    expect(createClient.mock.calls[0][1]).toBe('sb_publishable_test_only');
    expect(rpc).toHaveBeenCalledWith('health_ping');
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
    // First import of the route pulls in @sentry/node, which can take several
    // seconds on a cold Windows machine; CI is much faster.
  }, 30_000);

  it('reports db error (503) when the RPC fails or config is missing', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://exampleproject.supabase.co');
    vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_test_only');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { default: route } = await import('../v1/health.js');

    rpc.mockResolvedValueOnce({ data: null, error: { message: 'down' } });
    let res = await route.fetch(new Request('https://example.test/api/v1/health'));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, db: 'error' });

    vi.stubEnv('SUPABASE_URL', '');
    res = await route.fetch(new Request('https://example.test/api/v1/health'));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ db: 'error' });
    log.mockRestore();
  });
});
