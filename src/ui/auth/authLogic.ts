// Pure helpers for the M4 auth pages (#272): where a confirm link goes, which
// `next` values are honored, the redirect base for emailed links, and the
// user-facing error wording. No React and no Supabase imports, so it's cheap to
// unit-test.

import { ROUTE_PATHS, type Route } from '../../routes';

/** Minimum password length. Matches Supabase Auth → Providers → Email →
 *  "Minimum password length" (10) in both projects. */
export const MIN_PASSWORD_LENGTH = 10;

/** The `type` values our email templates put on /auth/confirm links
 *  (supabase/templates/*.html). Anything else is treated as a bad link. */
export type ConfirmType = 'email' | 'invite' | 'recovery' | 'email_change';
const CONFIRM_TYPES: ReadonlySet<string> = new Set<ConfirmType>(['email', 'invite', 'recovery', 'email_change']);

export function parseConfirmType(type: string | undefined): ConfirmType | null {
  return type && CONFIRM_TYPES.has(type) ? (type as ConfirmType) : null;
}

/** Routes a confirm link's `next` may send someone to. Never the auth pages
 *  themselves, and never anything outside this list. */
const NEXT_ROUTES: readonly Route[] = ['home', 'profile', 'waitlist'];

/**
 * The route named by `next`, or null if it isn't one we allow. Only an exact
 * same-origin path from NEXT_ROUTES passes: absolute URLs (`https://…`),
 * protocol-relative (`//evil.com`), backslash tricks, queries, fragments, and
 * unknown paths are all rejected.
 */
export function safeNextRoute(next: string | undefined | null): Route | null {
  if (typeof next !== 'string' || next.length === 0 || next.length > 64) return null;
  if (!next.startsWith('/') || next.startsWith('//') || /[\\?#:@%\s]/.test(next)) return null;
  const path = next.length > 1 ? next.replace(/\/+$/, '') : next;
  return NEXT_ROUTES.find(r => ROUTE_PATHS[r] === path) ?? null;
}

/** Where a verified confirm link lands. Invite and recovery always set a
 *  password first; an email change always shows Profile; only a sign-in link
 *  (`email`) honors a safe `next`. */
export function routeAfterConfirm(type: ConfirmType, next?: string | null): Route {
  switch (type) {
    case 'invite':
    case 'recovery':
      return 'set-password';
    case 'email_change':
      return 'profile';
    case 'email':
      return safeNextRoute(next) ?? 'home';
  }
}

/**
 * The base URL Supabase should build emailed links from (`redirectTo` /
 * `emailRedirectTo`, rendered by the templates as `{{ .RedirectTo }}`). It's
 * this page's origin, with no path: production gives
 * https://drift.bayleaflabs.com, a preview gives its own *.vercel.app host. If
 * the origin isn't on the project's Redirect URLs list, Supabase falls back to
 * the Site URL, so a stray host can never receive a link.
 */
export function emailRedirectBase(loc: Pick<Location, 'origin'> = window.location): string {
  return loc.origin;
}

/** `error.code` from a Supabase AuthError (or anything shaped like one). */
export function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function errorName(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'name' in error ? String((error as { name: unknown }).name) : undefined;
}

/** Problems that say nothing about the account: offline, rate-limited, or a
 *  build without sign-in. Null for everything else, which callers replace
 *  with their own generic wording. */
export function environmentMessage(error: unknown): string | null {
  const code = errorCode(error);
  if (code === 'supabase_not_configured') return "Sign-in isn't available in this build of Drift.";
  if (code === 'over_request_rate_limit' || code === 'over_email_send_rate_limit') {
    return 'Too many tries. Wait a few minutes and try again.';
  }
  if (errorName(error) === 'AuthRetryableFetchError' || error instanceof TypeError) {
    return "Couldn't reach Drift. Check your connection and try again.";
  }
  return null;
}

export const MSG = {
  badCredentials: 'Check your email and password.',
  linkSent: 'If that address has an account, a link is on its way. It works once and expires in 1 hour.',
  badCode: "That code didn't work. Check your authenticator app and try again.",
  badLink: 'This link has expired or was already used.',
  generic: 'Something went wrong. Try again.',
} as const;

/** Client-side checks for a new password. Null when it's acceptable. */
export function passwordProblem(password: string, confirm: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (password !== confirm) return "The passwords don't match.";
  return null;
}

/** Wording for a rejected password update. */
export function passwordUpdateMessage(error: unknown): string {
  const env = environmentMessage(error);
  if (env) return env;
  switch (errorCode(error)) {
    case 'weak_password': return 'Choose a stronger password: longer, and not a common one.';
    case 'same_password': return 'Choose a password different from your current one.';
    case 'reauthentication_needed':
    case 'reauth_nonce_missing': return 'For security, sign in again, then change your password.';
    case 'session_not_found':
    case 'session_expired': return 'Your session ended. Sign in again.';
    default: return MSG.generic;
  }
}

/** Six digits, ignoring spaces a user might paste in. */
export function normalizeTotp(code: string): string | null {
  const digits = code.replace(/\s+/g, '');
  return /^\d{6}$/.test(digits) ? digits : null;
}
