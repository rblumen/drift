// src/sync/serverApi.ts — one call to Drift's own `/api/v1/` routes with the
// signed-in user's access token (spec-account-linking §6). Signed-in mode only:
// the client is passed in, never imported as a value, so guest mode loads no
// Supabase code and makes none of these requests.
//
// Errors are SyncApiError with a fixed code: the route's `{ error }` code when
// it is one, else `http_<status>`, with the reply's request ID as `ref` (§5.9:
// "Error ref 7F3K9A2B"). Failed calls are kept in memory for a problem report
// (route, status, code and request ID only). Nothing here logs.

import type { SupabaseClient } from '@supabase/supabase-js';
import { SyncApiError } from './api';
import { recordFailedRequest, shortRef } from '../support/diagnostics';

const CODE = /^[a-z][a-z_]{0,63}$/;

export interface CallOptions {
  body?: unknown;
  timeoutMs?: number;
  /** Treat 409 as worth retrying (a sync already running). */
  retry409?: boolean;
}

export async function callServer(
  client: SupabaseClient,
  method: string,
  path: string,
  opts: CallOptions = {},
): Promise<Record<string, unknown>> {
  let token: string | undefined;
  try {
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    token = data.session?.access_token;
  } catch {
    throw new SyncApiError('session_unavailable', true);
  }
  if (!token) throw new SyncApiError('not_authenticated', false);

  const { body } = opts;
  let res: Response;
  let json: unknown = null;
  try {
    res = await fetch(`/api/v1/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
  } catch {
    recordFailedRequest({ path, status: 0, code: 'network', requestId: null });
    throw new SyncApiError('network', true);
  }
  const requestId = res.headers.get('X-Request-Id');
  try {
    json = await res.json();
  } catch {
    // Not JSON (a proxy error page, or a cut-off reply): handled below.
  }
  if (!res.ok) {
    const error = (json as { error?: unknown } | null)?.error;
    const code = typeof error === 'string' && CODE.test(error) ? error : `http_${res.status}`;
    recordFailedRequest({ path, status: res.status, code, requestId });
    throw new SyncApiError(
      code,
      res.status >= 500 || res.status === 429 || (opts.retry409 === true && res.status === 409),
      shortRef(requestId),
    );
  }
  if (typeof json !== 'object' || json === null) {
    recordFailedRequest({ path, status: res.status, code: 'unexpected_response', requestId });
    throw new SyncApiError('unexpected_response', false, shortRef(requestId));
  }
  return json as Record<string, unknown>;
}
