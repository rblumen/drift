// Per-IP rate limits for unauthenticated or abuse-prone routes (waitlist, problem
// reports, open-beta signup; spec-account-linking D6, §5.2, §5.9), and per-user
// limits for authenticated routes that cost third-party calls (linking, §6).
//
// Backed by the server-only `rate_limits` table through the RPC
//   check_rate_limit(p_key text, p_window_seconds integer, p_max integer) returns boolean
// called with the secret-key client (D18: rate limits are on the secret-key list).
// The key is `<route>:<HMAC-SHA256 hex of the client IP>`, keyed with TICKER_REF_KEY
// (at least 32 characters, as in tickerRef.ts) and an `ip:` prefix for domain
// separation. IPv6 addresses count per /64 (ipBucket). Raw IPs are never stored, and unlike a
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

/** Same floor as tickerRef.ts: a short key would make the HMAC guessable. */
const MIN_KEY_LENGTH = 32;

/** `<route>:<HMAC-SHA256 hex>` of a domain-separated subject (`ip:…`, `user:…`). */
function hashedKey(route: string, subject: string, key: string): string {
  if (key.length < MIN_KEY_LENGTH) throw new Error('TICKER_REF_KEY is too short');
  const digest = createHmac('sha256', Buffer.from(key, 'utf8')).update(subject, 'utf8').digest('hex');
  return `${route}:${digest}`;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HEXTET = /^[0-9a-f]{1,4}$/;

/** The eight 16-bit groups of an IPv6 address, or null if it isn't one. Accepts
 *  `::` compression and a dotted IPv4 tail (`::ffff:192.0.2.1`). */
function ipv6Groups(addr: string): number[] | null {
  const parts = addr.split('::');
  if (parts.length > 2) return null;
  const side = (s: string): string[] | null => {
    if (s === '') return [];
    const out: string[] = [];
    const items = s.split(':');
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (i === items.length - 1 && IPV4.test(item)) {
        const [a, b, c, d] = item.split('.').map(Number);
        out.push(((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
      } else if (HEXTET.test(item)) {
        out.push(item);
      } else {
        return null;
      }
    }
    return out;
  };
  const head = side(parts[0]);
  const tail = parts.length === 2 ? side(parts[1]) : [];
  if (head === null || tail === null) return null;
  // A dotted IPv4 tail is only allowed at the very end of the address.
  if (parts.length === 2 && parts[0] !== '' && parts[0].split(':').some(p => p.includes('.'))) return null;
  const fill = 8 - head.length - tail.length;
  if (parts.length === 2 ? fill < 1 : fill !== 0) return null;
  return [...head, ...Array<string>(Math.max(fill, 0)).fill('0'), ...tail].map(h => parseInt(h, 16));
}

/**
 * The address a rate limit counts against. IPv4 as is; IPv6 by its /64 (one
 * subscriber usually holds a whole /64, so per-address limits are trivially
 * dodged); an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) as its IPv4 address.
 * Zone IDs and brackets are dropped. Anything unparseable is used as given.
 */
export function ipBucket(raw: string): string {
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (IPV4.test(ip)) return ip;
  if (!ip.includes(':')) return raw;
  const groups = ipv6Groups(ip.split('%')[0]);
  if (groups === null) return raw;
  if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
  }
  return `${groups.slice(0, 4).map(g => g.toString(16)).join(':')}::/64`;
}

/** Per-address key: IPv6 bucketed by /64 (ipBucket). */
export function rateLimitKey(route: string, ip: string, key: string = env.tickerRefKey()): string {
  return hashedKey(route, `ip:${ipBucket(ip)}`, key);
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
