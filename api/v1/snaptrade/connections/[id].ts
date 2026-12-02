// DELETE /api/v1/snaptrade/connections/:id (spec-account-linking §5.5 step 7, §6).
//
// Removes one of the caller's brokerage logins: first at SnapTrade (so the
// brokerage access ends), then in the database, which cascades its linked
// accounts, assignments and holdings (delete_brokerage_login). SnapTrade deletes
// asynchronously, so the database also records the removal and syncs skip the
// connection until SnapTrade stops listing it.
//
// Idempotent: a connection SnapTrade no longer has, or a login already gone from
// the database, still answers 200. If SnapTrade succeeds and the database fails,
// retrying finishes the job. Only the personal key's owner reaches this route,
// and the database delete only ever matches the caller's own rows.
//
// Responses: 200 { ok: true, removed: boolean } | 400 invalid_request | 401 |
//            403 linking_unavailable / mfa_required | 502/503 snaptrade_* | 503 db_unavailable.

import { HttpError } from '../../../_lib/errors.js';
import { handler, json, type RequestContext } from '../../../_lib/handler.js';
import { defaultLinkingDeps, linkingContext, type LinkingDeps } from '../../../_lib/linking.js';
import { CONNECTION_ID } from '../../../_lib/snaptrade.js';

/** The `:id` segment of /api/v1/snaptrade/connections/:id. */
export function connectionIdFrom(request: Request): string {
  const path = new URL(request.url).pathname;
  const m = /\/api\/v1\/snaptrade\/connections\/([^/]+)\/?$/.exec(path);
  let id = '';
  try {
    id = m ? decodeURIComponent(m[1]) : '';
  } catch {
    // Malformed percent-encoding: falls through to 400.
  }
  if (!CONNECTION_ID.test(id)) throw new HttpError(400, 'invalid_request');
  return id;
}

export function createDeleteConnectionHandler(deps: LinkingDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    const link = await linkingContext(request, ctx, deps);
    const id = connectionIdFrom(request);
    const removedAtSnapTrade = await link.api.deleteConnection(id);
    const removedHere = await link.writer.deleteLogin(id);
    return json({ ok: true, removed: removedAtSnapTrade || removedHere });
  };
}

export const deleteConnectionRoute = handler(
  { route: 'snaptrade.connections.delete', methods: ['DELETE'] },
  createDeleteConnectionHandler(defaultLinkingDeps),
);

export default { fetch: deleteConnectionRoute };
