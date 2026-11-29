// Supabase access-token verification (spec-account-linking D17, §6, §8).
//
// Tokens are verified locally against the project's JWKS with `jose`: signature
// (asymmetric keys only), issuer `<SUPABASE_URL>/auth/v1`, audience
// `authenticated`, and expiry. The user ID comes from the token's `sub`, never
// from a request body.
//
// JWKS `apikey` header: Supabase serves `/auth/v1/.well-known/jwks.json` through
// its API gateway. On some projects the gateway rejects requests without an
// `apikey` header, so when VITE_SUPABASE_PUBLISHABLE_KEY is set we send it. The
// publishable key is public by design, so sending it costs nothing; when it is
// unset the request goes without it.

import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { env } from './env.js';
import { HttpError } from './errors.js';

/** Supabase's asymmetric signing algorithms. HS256 (the legacy shared secret) is
 *  deliberately rejected: D17 uses asymmetric keys only. */
const ALLOWED_ALGORITHMS = ['ES256', 'RS256'];
const AUDIENCE = 'authenticated';
/** Small allowance for clock drift between Supabase and the function host. */
const CLOCK_TOLERANCE_SECONDS = 5;

export interface AuthResult {
  userId: string;
}

export interface VerifyOptions {
  /** Key source; defaults to the project's remote JWKS (cached per instance). */
  getKey?: JWTVerifyGetKey;
  /** Supabase project URL; defaults to SUPABASE_URL. */
  supabaseUrl?: string;
  /** Override "now" (tests). */
  currentDate?: Date;
}

let cachedJwks: { url: string; getKey: JWTVerifyGetKey } | null = null;

/** The project's remote JWKS, created once per function instance. jose caches the
 *  fetched keys and refetches when it meets an unknown `kid` (key rotation). */
export function supabaseJwks(supabaseUrl: string = env.supabaseUrl()): JWTVerifyGetKey {
  if (cachedJwks?.url === supabaseUrl) return cachedJwks.getKey;
  const publishableKey = env.supabasePublishableKeyOptional();
  const getKey = createRemoteJWKSet(new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`), {
    headers: publishableKey ? { apikey: publishableKey } : undefined,
    timeoutDuration: 3000,
  });
  cachedJwks = { url: supabaseUrl, getKey };
  return getKey;
}

/** Verify a Supabase access token. Throws HttpError 401 (`auth_expired` or
 *  `auth_invalid`); a JWKS fetch failure is 503 `auth_unavailable`. */
export async function verifyAccessToken(token: string, opts: VerifyOptions = {}): Promise<AuthResult> {
  const supabaseUrl = opts.supabaseUrl ?? env.supabaseUrl();
  const getKey = opts.getKey ?? supabaseJwks(supabaseUrl);
  try {
    const { payload } = await jwtVerify(token, getKey, {
      issuer: `${supabaseUrl}/auth/v1`,
      audience: AUDIENCE,
      algorithms: ALLOWED_ALGORITHMS,
      requiredClaims: ['exp', 'sub'],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      currentDate: opts.currentDate,
    });
    if (typeof payload.sub !== 'string' || payload.sub === '') {
      throw new HttpError(401, 'auth_invalid');
    }
    return { userId: payload.sub };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err instanceof joseErrors.JWTExpired) throw new HttpError(401, 'auth_expired');
    // JWKS endpoint unreachable, non-200 (e.g. a gateway wanting `apikey`), or
    // unparseable: our problem, not the caller's token.
    if (
      err instanceof joseErrors.JWKSTimeout ||
      err instanceof joseErrors.JWKSInvalid ||
      (err instanceof joseErrors.JOSEError && err.code === 'ERR_JOSE_GENERIC')
    ) {
      throw new HttpError(503, 'auth_unavailable');
    }
    if (err instanceof joseErrors.JOSEError) throw new HttpError(401, 'auth_invalid');
    // Network or other failure reaching the JWKS endpoint.
    throw new HttpError(503, 'auth_unavailable');
  }
}

/** The token from `Authorization: Bearer <token>`, or null when absent. Throws 401
 *  `auth_invalid` for a malformed header. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (header === null || header.trim() === '') return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match) throw new HttpError(401, 'auth_invalid');
  return match[1];
}

/** Require a valid user token on the request (all endpoints except waitlist). */
export async function requireUser(request: Request, opts: VerifyOptions = {}): Promise<AuthResult> {
  const token = bearerToken(request);
  if (token === null) throw new HttpError(401, 'auth_missing');
  return verifyAccessToken(token, opts);
}
