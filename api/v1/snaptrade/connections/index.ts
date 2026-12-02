// GET /api/v1/snaptrade/connections (spec-account-linking §5.5 step 7, §6).
//
// The caller's own brokerage logins with status, for the connection list:
//   { connections: [{ id, institution, status, created_at, accounts, last_synced_at }] }
// `accounts` is a count; no account names, numbers or balances. Read from the
// database as the caller (RLS), not from SnapTrade: status is what the last sync
// found. Other members' logins (visible through a shared household) aren't
// listed; the household view shows those (M5b).
//
// Responses: 200 | 401 | 403 linking_unavailable / mfa_required | 503 db_unavailable.

import { handler, json, type RequestContext } from '../../../_lib/handler.js';
import { defaultLinkingDeps, linkingContext, type LinkingDeps } from '../../../_lib/linking.js';

export function createConnectionsHandler(deps: LinkingDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    const link = await linkingContext(request, ctx, deps);
    return json({ connections: await link.db.ownLogins(link.userId) });
  };
}

export const connectionsRoute = handler(
  { route: 'snaptrade.connections', methods: ['GET'] },
  createConnectionsHandler(defaultLinkingDeps),
);

export default { fetch: connectionsRoute };
