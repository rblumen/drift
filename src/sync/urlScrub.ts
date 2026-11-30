// Reads auth parameters from the address bar once, at startup, then removes them
// (spec-account-linking §5.1, §8: "URL scrubbed after auth callbacks and invite
// links"). Analytics, history, and anything shared from the address bar never see
// a token. Pages that need the values read captureAuthParams()'s result.
//
// `?demo` is left alone: App.tsx reads and removes it itself.

/** Query and hash keys that carry auth or referral data. */
export const SCRUBBED_KEYS = [
  'code',
  'token_hash',
  'type',
  'next',
  'ref',
  'error',
  'error_code',
  'error_description',
  'access_token',
  'refresh_token',
  'expires_at',
  'expires_in',
  'token_type',
  'provider_token',
] as const;

export type ScrubbedKey = (typeof SCRUBBED_KEYS)[number];
export type AuthParams = Partial<Record<ScrubbedKey, string>>;

interface LocationLike { pathname: string; search: string; hash: string }
interface HistoryLike { replaceState(data: unknown, unused: string, url?: string): void }

/** Collect the scrubbed keys from the query string and the hash, and rewrite the
 *  address without them. Returns the values found (query wins over hash). */
export function scrubAuthParams(location: LocationLike, history: HistoryLike): AuthParams {
  const query = new URLSearchParams(location.search);
  const hash = new URLSearchParams(location.hash.startsWith('#') ? location.hash.slice(1) : location.hash);
  const found: AuthParams = {};
  let changed = false;

  for (const key of SCRUBBED_KEYS) {
    const fromQuery = query.get(key);
    const fromHash = hash.get(key);
    const value = fromQuery ?? fromHash;
    if (value !== null) found[key] = value;
    if (query.has(key)) { query.delete(key); changed = true; }
    if (hash.has(key)) { hash.delete(key); changed = true; }
  }

  if (changed) {
    const search = query.toString();
    const rest = hash.toString();
    history.replaceState({}, '', location.pathname + (search ? `?${search}` : '') + (rest ? `#${rest}` : ''));
  }
  return found;
}

let captured: AuthParams | null = null;

/** Scrub the real address bar once and remember what it held. Later calls
 *  return the same values. */
export function captureAuthParams(): AuthParams {
  if (captured === null) captured = scrubAuthParams(window.location, window.history);
  return captured;
}

/** Tests only. */
export function resetCapturedAuthParamsForTests(): void {
  captured = null;
}
