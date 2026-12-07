// DELETE /api/v1/snaptrade/connections/:id (spec-account-linking §5.5 step 7, §6).
//
// Removes one of the caller's brokerage logins: first at SnapTrade (so the
// brokerage access ends), then in the database, which cascades its linked
// accounts, assignments and holdings (delete_brokerage_login). SnapTrade deletes
// asynchronously, so the database also records the removal and syncs skip the
// connection until SnapTrade stops listing it.
//
// Only the caller's own connection is deleted at SnapTrade: one the database says
// is theirs, or (never synced, so not stored yet) one SnapTrade lists for the
// caller's own SnapTrade user. Anything else answers the same 200
// { ok: true, removed: false } without touching SnapTrade or the database, so the
// response never says whether an ID exists. Today only the personal key's owner
// reaches this route, and every connection on that key is theirs; the check
// keeps that true when one key serves many users (commercial mode, M9).
//
// Idempotent: a connection SnapTrade no longer has, or a login already gone from
// the database, still answers 200. If SnapTrade succeeds and the database fails,
// retrying finishes the job: a stored login is still the caller's, and an unsynced
// one stays on SnapTrade's list until its deletion completes. The database delete
// only ever matches the caller's own rows.
//
// Responses: 200 { ok: true, removed: boolean } | 400 invalid_request | 401 |
//            403 linking_unavailable / mfa_required | 429 rate_limited (20 per 10 minutes per user) |
//            502/503 snaptrade_* | 503 db_unavailable / rate_limit_unavailable.

import { HttpError } from '../../../_lib/errors.js';
import { handler, json, type RequestContext } from '../../../_lib/handler.js';
import { defaultLinkingDeps, LINKING_RATE_RULES, linkingContext, type LinkingContext, type LinkingDeps } from '../../../_lib/linking.js';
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

/** True when the connection is the caller's: stored as theirs, or listed by
 *  SnapTrade for the caller's own SnapTrade user (linked, never synced). */
async function isCallersConnection(link: LinkingContext, id: string): Promise<boolean> {
  if (await link.db.ownsLogin(link.userId, id)) return true;
  // Personal mode: the key is the caller's SnapTrade user (linkingContext checked
  // the caller is its owner). Commercial mode must list the caller's own user.
  const listed = await link.api.listConnections();
  return listed.some(c => c?.id === id);
}

export function createDeleteConnectionHandler(deps: LinkingDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    const link = await linkingContext(request, ctx, deps, LINKING_RATE_RULES.remove);
    const id = connectionIdFrom(request);
    if (!(await isCallersConnection(link, id))) return json({ ok: true, removed: false });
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
