// Per-IP rate limits for unauthenticated or abuse-prone routes (waitlist, problem
// reports, open-beta signup; spec-account-linking D6, §5.2, §5.9), and per-user
// limits for authenticated routes that cost third-party calls (linking, §6).
//
// Backed by the server-only `rate_limits` table through the RPC
//   check_rate_limit(p_key text, p_window_seconds integer, p_max integer) returns boolean
// called with the secret-key client (D18: rate limits are on the secret-key list).
// The key is `<route>:<HMAC-SHA256 hex of the client IP>`, keyed with TICKER_REF_KEY
// and an `ip:` prefix for domain separation. Raw IPs are never stored, and unlike a
// plain hash, the stored value can't be reversed by hashing every IPv4 address.
// Per-user keys hash `user:<verified user ID>` the same way.
//
// Fails CLOSED: if the check can't run (DB down, RPC error), the request is refused
// with 503 `rate_limit_unavailable`. The limited routes are the ones open to the
// internet without a token, and they write to the same database, so failing open
// would hand an attacker an unmetered window exactly when the DB is struggling,
// while gaining legitimate callers nothing (their write would fail anyway).

import { createHmac } from 'node:crypto';
import { env } from './env.js';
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

/** `<route>:<HMAC-SHA256 hex>` of a domain-separated subject (`ip:…`, `user:…`). */
function hashedKey(route: string, subject: string, key: string): string {
  const digest = createHmac('sha256', Buffer.from(key, 'utf8')).update(subject, 'utf8').digest('hex');
  return `${route}:${digest}`;
}

export function rateLimitKey(route: string, ip: string, key: string = env.tickerRefKey()): string {
  return hashedKey(route, `ip:${ip}`, key);
}

/** Per-user key for authenticated routes: the verified user ID, never an IP.
 *  Same construction as rateLimitKey, with a `user:` prefix. */
export function userRateLimitKey(route: string, userId: string, key: string = env.tickerRefKey()): string {
  return hashedKey(route, `user:${userId}`, key);
}

async function checkKey(
  key: () => string,
  rule: RateLimitRule,
  client: Pick<SupabaseClient, 'rpc'>,
): Promise<boolean> {
  const { data, error } = await client.rpc('check_rate_limit', {
    p_key: key(),
    p_window_seconds: rule.windowSeconds,
    p_max: rule.max,
  });
  if (error || typeof data !== 'boolean') throw new HttpError(503, 'rate_limit_unavailable');
  return data;
}

async function enforce(check: () => Promise<boolean>): Promise<void> {
  let allowed: boolean;
  try {
    allowed = await check();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(503, 'rate_limit_unavailable');
  }
  if (!allowed) throw new HttpError(429, 'rate_limited');
}

/** True when the request is within the limit. Throws HttpError 503 when the check
 *  itself fails (fail closed, see above). */
export async function checkRateLimit(
  request: Request,
  rule: RateLimitRule,
  client: Pick<SupabaseClient, 'rpc'> = supabaseAdmin(),
): Promise<boolean> {
  return checkKey(() => rateLimitKey(rule.route, clientIp(request)), rule, client);
}

/** Throw 429 `rate_limited` when over the limit. */
export async function enforceRateLimit(
  request: Request,
  rule: RateLimitRule,
  client?: Pick<SupabaseClient, 'rpc'>,
): Promise<void> {
  await enforce(() => checkRateLimit(request, rule, client));
}

/** Per-user limit for authenticated routes (linking). `userId` must come from the
 *  verified token. Throws 429 `rate_limited` when over, 503 when the check fails. */
export async function enforceUserRateLimit(
  userId: string,
  rule: RateLimitRule,
  client?: Pick<SupabaseClient, 'rpc'>,
): Promise<void> {
  await enforce(() => checkKey(() => userRateLimitKey(rule.route, userId), rule, client ?? supabaseAdmin()));
}
