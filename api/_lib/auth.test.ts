import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bearerToken, requireUser, supabaseJwks, verifyAccessToken } from './auth.js';
import { HttpError } from './errors.js';

// A locally generated EC P-256 key stands in for the project's signing key; the
// JWKS is served from memory. Nothing here talks to Supabase.
const SUPABASE_URL = 'https://exampleproject.supabase.co';
const ISSUER = `${SUPABASE_URL}/auth/v1`;
const USER_ID = '00000000-0000-4000-8000-000000000001';

let privateKey: CryptoKey;
let jwk: JWK;
let getKey: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  privateKey = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'test-key-1', alg: 'ES256', use: 'sig' };
  getKey = createLocalJWKSet({ keys: [jwk] });
});

function token(overrides: { iss?: string; aud?: string; exp?: number | string; sub?: string | null; key?: CryptoKey; kid?: string } = {}) {
  const jwt = new SignJWT({ role: 'authenticated' })
    .setProtectedHeader({ alg: 'ES256', kid: overrides.kid ?? 'test-key-1' })
    .setIssuer(overrides.iss ?? ISSUER)
    .setAudience(overrides.aud ?? 'authenticated')
    .setIssuedAt()
    .setExpirationTime(overrides.exp ?? '1h');
  if (overrides.sub !== null) jwt.setSubject(overrides.sub ?? USER_ID);
  return jwt.sign(overrides.key ?? privateKey);
}

async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof HttpError ? `${err.status} ${err.code}` : `other: ${String(err)}`;
  }
  return 'resolved';
}

const opts = () => ({ getKey, supabaseUrl: SUPABASE_URL });

describe('verifyAccessToken', () => {
  it('accepts a valid token and returns the user ID from `sub`', async () => {
    await expect(verifyAccessToken(await token(), opts())).resolves.toEqual({ userId: USER_ID });
  });

  it('rejects an expired token', async () => {
    const expired = await token({ exp: Math.floor(Date.now() / 1000) - 60 });
    expect(await errorCode(verifyAccessToken(expired, opts()))).toBe('401 auth_expired');
  });

  it('rejects the wrong issuer', async () => {
    const t = await token({ iss: 'https://otherproject.supabase.co/auth/v1' });
    expect(await errorCode(verifyAccessToken(t, opts()))).toBe('401 auth_invalid');
  });

  it('rejects the wrong audience', async () => {
    const t = await token({ aud: 'anon' });
    expect(await errorCode(verifyAccessToken(t, opts()))).toBe('401 auth_invalid');
  });

  it('rejects a token signed by another key', async () => {
    const other = await generateKeyPair('ES256');
    const t = await token({ key: other.privateKey });
    expect(await errorCode(verifyAccessToken(t, opts()))).toBe('401 auth_invalid');
  });

  it('rejects a token without `sub`', async () => {
    const t = await token({ sub: null });
    expect(await errorCode(verifyAccessToken(t, opts()))).toBe('401 auth_invalid');
  });

  it('rejects HS256 (legacy shared-secret) tokens', async () => {
    const secret = new TextEncoder().encode('x'.repeat(32));
    const t = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setIssuer(ISSUER)
      .setAudience('authenticated').setSubject(USER_ID).setExpirationTime('1h').sign(secret);
    expect(await errorCode(verifyAccessToken(t, opts()))).toBe('401 auth_invalid');
  });

  it('rejects garbage', async () => {
    expect(await errorCode(verifyAccessToken('not-a-jwt', opts()))).toBe('401 auth_invalid');
  });
});

describe('bearerToken / requireUser', () => {
  const req = (auth?: string) => new Request('https://example.test/api/v1/x', { headers: auth ? { Authorization: auth } : {} });

  it('parses the header', () => {
    expect(bearerToken(req())).toBeNull();
    expect(bearerToken(req('Bearer abc.def.ghi'))).toBe('abc.def.ghi');
    expect(bearerToken(req('bearer abc'))).toBe('abc');
    expect(() => bearerToken(req('Basic abc'))).toThrow(HttpError);
    expect(() => bearerToken(req('Bearer a b'))).toThrow(HttpError);
  });

  it('requires a token', async () => {
    expect(await errorCode(requireUser(req(), opts()))).toBe('401 auth_missing');
    await expect(requireUser(req(`Bearer ${await token()}`), opts())).resolves.toEqual({ userId: USER_ID });
  });
});

describe('supabaseJwks (remote)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('fetches the project JWKS, sending the publishable key as `apikey`', async () => {
    const url = 'https://remoteproject.supabase.co';
    vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_test_only');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const t = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: 'test-key-1' })
      .setIssuer(`${url}/auth/v1`).setAudience('authenticated').setSubject(USER_ID)
      .setExpirationTime('1h').sign(privateKey);
    await expect(verifyAccessToken(t, { supabaseUrl: url, getKey: supabaseJwks(url) })).resolves.toEqual({ userId: USER_ID });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0] as unknown as [URL | string, RequestInit];
    expect(String(calledUrl)).toBe(`${url}/auth/v1/.well-known/jwks.json`);
    expect(new Headers(init.headers).get('apikey')).toBe('sb_publishable_test_only');
  });

  it('reports an unreachable or refusing JWKS endpoint as 503, not a bad token', async () => {
    const url = 'https://downproject.supabase.co';
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 401 })));
    const t = await token({ iss: `${url}/auth/v1` });
    expect(await errorCode(verifyAccessToken(t, { supabaseUrl: url, getKey: supabaseJwks(url) }))).toBe('503 auth_unavailable');
  });
});
