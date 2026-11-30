import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from './errors.js';
import { checkRateLimit, clientIp, enforceRateLimit, rateLimitKey } from './rateLimit.js';

// The admin client is replaced by a stub `rpc`; nothing talks to Supabase.
const rule = { route: 'waitlist', windowSeconds: 3600, max: 5 };
const req = (headers: Record<string, string>) => new Request('https://example.test/api/v1/waitlist', { headers });
const stub = (result: { data: unknown; error: unknown }) => ({ rpc: vi.fn(async () => result) });

const KEY = 'test-ticker-ref-key-0123456789abcdef0123456789';

describe('rateLimit', () => {
  beforeEach(() => vi.stubEnv('TICKER_REF_KEY', KEY));
  afterEach(() => vi.unstubAllEnvs());

  it('reads the client IP from x-real-ip, then x-forwarded-for', () => {
    expect(clientIp(req({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1' }))).toBe('203.0.113.7');
    expect(clientIp(req({ 'x-forwarded-for': '198.51.100.1, 10.0.0.1' }))).toBe('198.51.100.1');
    expect(clientIp(req({}))).toBe('unknown');
  });

  it('keys by route + HMAC of the IP, never the raw IP', () => {
    const key = rateLimitKey('waitlist', '203.0.113.7');
    expect(key).toBe(`waitlist:${createHmac('sha256', KEY).update('ip:203.0.113.7').digest('hex')}`);
    expect(key).not.toContain('203.0.113.7');
  });

  it('a different key gives a different hash (not reversible without the key)', () => {
    expect(rateLimitKey('waitlist', '203.0.113.7', 'another-key-0123456789abcdef0123456789'))
      .not.toBe(rateLimitKey('waitlist', '203.0.113.7'));
  });

  it('fails closed (503) when TICKER_REF_KEY is missing', async () => {
    vi.stubEnv('TICKER_REF_KEY', '');
    const client = stub({ data: true, error: null });
    await expect(enforceRateLimit(req({}), rule, client as never)).rejects.toMatchObject({ status: 503 });
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('calls check_rate_limit with the spec signature', async () => {
    const client = stub({ data: true, error: null });
    await expect(checkRateLimit(req({ 'x-real-ip': '203.0.113.7' }), rule, client as never)).resolves.toBe(true);
    expect(client.rpc).toHaveBeenCalledWith('check_rate_limit', {
      p_key: rateLimitKey('waitlist', '203.0.113.7'),
      p_window_seconds: 3600,
      p_max: 5,
    });
  });

  it('throws 429 when over the limit', async () => {
    await expect(enforceRateLimit(req({}), rule, stub({ data: false, error: null }) as never))
      .rejects.toMatchObject({ status: 429, code: 'rate_limited' });
  });

  it('fails closed (503) when the check errors or returns nonsense', async () => {
    for (const client of [
      stub({ data: null, error: { message: 'down' } }),
      stub({ data: 'yes', error: null }),
      { rpc: vi.fn(async () => { throw new Error('network'); }) },
    ]) {
      const err = await enforceRateLimit(req({}), rule, client as never).catch(e => e);
      expect(err).toBeInstanceOf(HttpError);
      expect(err).toMatchObject({ status: 503, code: 'rate_limit_unavailable' });
    }
  });
});
