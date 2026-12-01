// DELETE /api/v1/snaptrade/connections/:id (spec-account-linking §5.5 step 7, §6).
//
// Removes one of the caller's brokerage logins: first at SnapTrade (so the
// brokerage access ends), then in the database, which cascades its linked
// accounts, assignments and holdings (delete_brokerage_login, as the caller).
//
// Idempotent: a connection SnapTrade no longer has, or a login already gone from
// the database, still answers 200. A connection the database doesn't list as
// the caller's (linked but never synced) is removed at SnapTrade only. The
// caller's SnapTrade credentials (in personal mode, the owner's key) scope what
// that call can reach, and the database delete only ever matches the caller's
// own rows.
//
// Responses: 200 { ok: true, removed: boolean } | 400 invalid_request | 401 |
//            403 linking_unavailable | 502/503 snaptrade_* | 503 db_unavailable.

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
    const stored = await link.db.ownsLogin(link.userId, id);
    const removedAtSnapTrade = await link.api.deleteConnection(await link.creds(), id);
    const removedHere = stored ? await link.db.deleteLogin(id) : false;
    return json({ ok: true, removed: removedAtSnapTrade || removedHere });
  };
}

export const deleteConnectionRoute = handler(
  { route: 'snaptrade.connections.delete', methods: ['DELETE'] },
  createDeleteConnectionHandler(defaultLinkingDeps),
);

export default { fetch: deleteConnectionRoute };
