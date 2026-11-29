// Per-IP rate limits for unauthenticated or abuse-prone routes (waitlist, problem
// reports, open-beta signup; spec-account-linking D6, §5.2, §5.9).
//
// Backed by the server-only `rate_limits` table through the RPC
//   check_rate_limit(p_key text, p_window_seconds integer, p_max integer) returns boolean
// called with the secret-key client (D18: rate limits are on the secret-key list).
// The key is `<route>:<SHA-256 hex of the client IP>`, so raw IPs are never stored.
//
// Fails CLOSED: if the check can't run (DB down, RPC error), the request is refused
// with 503 `rate_limit_unavailable`. The limited routes are the ones open to the
// internet without a token, and they write to the same database, so failing open
// would hand an attacker an unmetered window exactly when the DB is struggling,
// while gaining legitimate callers nothing (their write would fail anyway).

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { HttpError } from './errors.js';
import { supabaseAdmin } from './supabaseAdmin.js';

export interface RateLimitRule {
  /** Stable route label, e.g. 'waitlist'. */
  route: string;
  windowSeconds: number;
  max: number;
}

/** Client IP as Vercel reports it. Vercel sets `x-real-ip` and overwrites
 *  `x-forwarded-for`, so neither can be spoofed by the caller on Vercel. */
export function clientIp(request: Request): string {
  const real = request.headers.get('x-real-ip')?.trim();
  if (real) return real;
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || 'unknown';
}

export function rateLimitKey(route: string, ip: string): string {
  return `${route}:${createHash('sha256').update(ip, 'utf8').digest('hex')}`;
}

/** True when the request is within the limit. Throws HttpError 503 when the check
 *  itself fails (fail closed, see above). */
export async function checkRateLimit(
  request: Request,
  rule: RateLimitRule,
  client: Pick<SupabaseClient, 'rpc'> = supabaseAdmin(),
): Promise<boolean> {
  const { data, error } = await client.rpc('check_rate_limit', {
    p_key: rateLimitKey(rule.route, clientIp(request)),
    p_window_seconds: rule.windowSeconds,
    p_max: rule.max,
  });
  if (error || typeof data !== 'boolean') throw new HttpError(503, 'rate_limit_unavailable');
  return data;
}

/** Throw 429 `rate_limited` when over the limit. */
export async function enforceRateLimit(
  request: Request,
  rule: RateLimitRule,
  client?: Pick<SupabaseClient, 'rpc'>,
): Promise<void> {
  let allowed: boolean;
  try {
    allowed = await checkRateLimit(request, rule, client);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(503, 'rate_limit_unavailable');
  }
  if (!allowed) throw new HttpError(429, 'rate_limited');
}
