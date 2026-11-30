// GET /api/v1/health (spec-account-linking §6).
//
// Reports which environment answered, which commit is deployed, whether the
// database responds, and whether the caller's token verifies:
//   { ok, env, sha, db: 'ok'|'error', auth: 'verified'|'cron'|'none'|'invalid' }
//
// It always pings the database with the RPC `health_ping()` through the
// PUBLISHABLE key (granted to `anon`). The daily Vercel Cron calls this route with
// `Authorization: Bearer <CRON_SECRET>`; that ping is what keeps the free Supabase
// project from pausing. The cron reports `auth: 'cron'`, an anonymous call
// `none`; a user access token is verified and reports `verified` or `invalid`.
//
// Never returns secrets or user data, and never imports supabaseAdmin.

import { createHash, timingSafeEqual } from 'node:crypto';
import { bearerToken, verifyAccessToken, type AuthResult } from '../_lib/auth.js';
import { env } from '../_lib/env.js';
import { HttpError } from '../_lib/errors.js';
import { handler, json, type RequestContext } from '../_lib/handler.js';
import { anonClient } from '../_lib/supabase.js';

export type HealthAuth = 'verified' | 'cron' | 'none' | 'invalid';

export interface HealthBody {
  ok: boolean;
  env: string;
  sha: string;
  db: 'ok' | 'error';
  auth: HealthAuth;
}

export interface HealthDeps {
  /** Resolves true when `health_ping()` answers. Must not throw (but may). */
  pingDb: () => Promise<boolean>;
  verifyToken: (token: string) => Promise<AuthResult>;
  cronSecret: () => string | undefined;
  driftEnv: () => string | undefined;
  sha: () => string;
}

async function pingDbWithPublishableKey(): Promise<boolean> {
  const { error } = await anonClient().rpc('health_ping');
  return !error;
}

export const defaultHealthDeps: HealthDeps = {
  pingDb: pingDbWithPublishableKey,
  verifyToken: token => verifyAccessToken(token),
  cronSecret: () => env.cronSecret(),
  driftEnv: () => env.driftEnv(),
  sha: () => env.gitShaShort(),
};

/** Constant-time comparison (hashing first equalises lengths). */
function sameSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

export function createHealthHandler(deps: HealthDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    let auth: HealthAuth = 'none';
    let token: string | null = null;
    try {
      token = bearerToken(request);
    } catch {
      auth = 'invalid';
      ctx.setErrorCode('auth_invalid');
    }

    const cronSecret = deps.cronSecret();
    const isCron = token !== null && cronSecret !== undefined && sameSecret(token, cronSecret);
    if (isCron) auth = 'cron';

    if (token !== null && !isCron) {
      try {
        const { userId } = await deps.verifyToken(token);
        ctx.setUserId(userId);
        auth = 'verified';
      } catch (err) {
        auth = 'invalid';
        ctx.setErrorCode(err instanceof HttpError ? err.code : 'auth_invalid');
      }
    }

    let db: HealthBody['db'] = 'error';
    try {
      db = (await deps.pingDb()) ? 'ok' : 'error';
    } catch {
      db = 'error';
    }
    if (db === 'error') ctx.setErrorCode('db_unavailable');

    const body: HealthBody = {
      ok: db === 'ok',
      env: deps.driftEnv() ?? 'unknown',
      sha: deps.sha(),
      db,
      auth,
    };
    // 503 when the database is down, so the cron run and uptime checks show red.
    return json(body, body.ok ? 200 : 503);
  };
}

export const healthRoute = handler({ route: 'health', methods: ['GET'] }, createHealthHandler(defaultHealthDeps));

export default { fetch: healthRoute };
