// POST /api/v1/waitlist (spec-account-linking §5.2, §6). Unauthenticated.
//
// Body: { email, interest: 'beta', heardFrom?, heardFromDetail?, note?,
//         updatesOptIn?, website? }
//   `website` is a hidden honeypot field: a real visitor never fills it. When it
//   is non-empty the route answers 200 as if it stored the entry, and stores
//   nothing (and spends no rate-limit budget).
//
// Responses: 200 { ok: true } | 400 invalid_request (also: not JSON) | 405 | 429 rate_limited |
//            503 rate_limit_unavailable / waitlist_unavailable.
// A duplicate (email, interest) also answers 200 { ok: true }, so the response
// never reveals whether an address is already on the list.
//
// Content-Type must be application/json (400 invalid_request otherwise), so a
// cross-site HTML form or no-cors fetch can't post here.
//
// Rate limit: 5 requests per hour per client IP (IPv6: per /64, rateLimit.ts). A
// real person submits once, with room for a typo or two and for several people
// behind one shared address (an office, a household); a spammer gets at most 120
// rows per address per day. No mail is sent yet, so there is no double opt-in:
// add one before the first email to this list.
//
// Logs carry route, status, timing and error code only, never the email or body
// (the handler wrapper logs nothing else). Uses the secret-key client (D18).

import { HttpError } from '../_lib/errors.js';
import { handler, json, type RequestContext } from '../_lib/handler.js';
import { enforceRateLimit, type RateLimitRule } from '../_lib/rateLimit.js';
import { supabaseAdmin } from '../_lib/supabaseAdmin.js';

export const WAITLIST_RATE_RULE: RateLimitRule = { route: 'waitlist', windowSeconds: 3600, max: 5 };

/** Values of "How did you hear about Drift?". Keep in step with
 *  src/ui/waitlist/WaitlistPage.tsx. `friend_family` is also what referrals
 *  pre-set (spec §5.2a). The column has no CHECK, so this list is the contract. */
export const HEARD_FROM = ['search', 'reddit', 'bogleheads', 'friend_family', 'social', 'other'] as const;
export type HeardFrom = (typeof HEARD_FROM)[number];

export const LIMITS = { email: 254, heardFromDetail: 200, note: 300, body: 4096 } as const;

export interface WaitlistRow {
  email: string;
  interest: 'beta';
  heard_from: HeardFrom | null;
  heard_from_detail: string | null;
  note: string | null;
  updates_opt_in: boolean;
}

export interface WaitlistDeps {
  /** Throws HttpError 429 / 503. */
  limit: (request: Request) => Promise<void>;
  /** Stores the row; an existing (email, interest) is not an error. */
  insert: (row: WaitlistRow) => Promise<void>;
}

export const defaultWaitlistDeps: WaitlistDeps = {
  limit: request => enforceRateLimit(request, WAITLIST_RATE_RULE),
  insert: async row => {
    const { error } = await supabaseAdmin()
      .from('waitlist')
      .upsert(row, { onConflict: 'email,interest', ignoreDuplicates: true });
    if (error && error.code !== '23505') throw new HttpError(503, 'waitlist_unavailable');
  },
};

const EMAIL_SHAPE = /^[^\s@]+@[^\s@.][^\s@]*\.[^\s@.]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const bad = () => new HttpError(400, 'invalid_request');

function optionalText(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw bad();
  const text = value.trim();
  if (text === '') return null;
  if (text.length > max || CONTROL_CHARS.test(text)) throw bad();
  return text;
}

/** Parse and validate the body. Returns null for a honeypot hit. */
export function parseWaitlistBody(raw: unknown): WaitlistRow | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw bad();
  const body = raw as Record<string, unknown>;

  if (body.website !== undefined && body.website !== null && body.website !== '') {
    return null;
  }

  if (typeof body.email !== 'string') throw bad();
  const email = body.email.trim().toLowerCase();
  if (email.length > LIMITS.email || !EMAIL_SHAPE.test(email) || CONTROL_CHARS.test(email)) throw bad();

  if (body.interest !== 'beta') throw bad();

  let heardFrom: HeardFrom | null = null;
  if (body.heardFrom !== undefined && body.heardFrom !== null && body.heardFrom !== '') {
    if (typeof body.heardFrom !== 'string' || !(HEARD_FROM as readonly string[]).includes(body.heardFrom)) throw bad();
    heardFrom = body.heardFrom as HeardFrom;
  }

  if (body.updatesOptIn !== undefined && typeof body.updatesOptIn !== 'boolean') throw bad();

  return {
    email,
    interest: 'beta',
    heard_from: heardFrom,
    heard_from_detail: optionalText(body.heardFromDetail, LIMITS.heardFromDetail),
    note: optionalText(body.note, LIMITS.note),
    updates_opt_in: body.updatesOptIn === true,
  };
}

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > LIMITS.body) throw bad();
  try {
    return JSON.parse(text);
  } catch {
    throw bad();
  }
}

/** `application/json`, with or without parameters (`; charset=utf-8`). */
export function isJsonContentType(request: Request): boolean {
  const type = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  return type === 'application/json';
}

export function createWaitlistHandler(deps: WaitlistDeps) {
  return async (request: Request, _ctx: RequestContext): Promise<Response> => {
    // A cross-site form or no-cors fetch can only send form or text types without
    // a CORS preflight, which this route never grants; requiring JSON keeps those
    // posts out. The page sends this header (src/ui/waitlist/WaitlistPage.tsx).
    if (!isJsonContentType(request)) throw bad();
    const row = parseWaitlistBody(await readJson(request));
    if (row === null) return json({ ok: true }); // honeypot: look stored, store nothing
    await deps.limit(request);
    await deps.insert(row);
    return json({ ok: true });
  };
}

export const waitlistRoute = handler(
  { route: 'waitlist', methods: ['POST'] },
  createWaitlistHandler(defaultWaitlistDeps),
);

export default { fetch: waitlistRoute };
