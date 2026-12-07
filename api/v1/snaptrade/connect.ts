// POST /api/v1/snaptrade/connect (spec-account-linking §5.5 step 1, §6, §6.4).
//
// Body (optional): { reconnect?: <login id> }
//   reconnect re-authenticates one of the caller's existing logins in place
//   ("needs re-authentication" → Reconnect) instead of adding a new one.
//
// Returns { url }: a one-time SnapTrade portal link for a READ-ONLY connection
// (D4). The browser opens it as a top-level navigation (§8 CSP), and the portal
// sends it back to RETURN_PATH on this deployment; the client then syncs.
// The URL is a short-lived credential: it is returned, never logged.
//
// Responses: 200 { url } | 400 invalid_request | 401 | 403 linking_unavailable / mfa_required |
//            404 not_found (reconnect of a login that isn't the caller's) |
//            429 rate_limited (10 per 10 minutes per user, reconnects included) |
//            502/503 snaptrade_* | 503 db_unavailable / rate_limit_unavailable.

import { HttpError } from '../../_lib/errors.js';
import { handler, json, type RequestContext } from '../../_lib/handler.js';
import { defaultLinkingDeps, LINKING_RATE_RULES, linkingContext, type LinkingDeps } from '../../_lib/linking.js';
import { CONNECTION_ID } from '../../_lib/snaptrade.js';

/** Where the portal returns. The client's linking UI (M5 PR 4) picks this up. */
export const RETURN_PATH = '/?linked=1';
const MAX_BODY = 1024;

const bad = () => new HttpError(400, 'invalid_request');

async function parseBody(request: Request): Promise<{ reconnect?: string }> {
  const text = await request.text();
  if (text.trim() === '') return {};
  if (text.length > MAX_BODY) throw bad();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw bad();
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw bad();
  const { reconnect } = raw as Record<string, unknown>;
  if (reconnect === undefined || reconnect === null) return {};
  if (typeof reconnect !== 'string' || !CONNECTION_ID.test(reconnect)) throw bad();
  return { reconnect };
}

export function createConnectHandler(deps: LinkingDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    const link = await linkingContext(request, ctx, deps, LINKING_RATE_RULES.connect);
    const { reconnect } = await parseBody(request);
    if (reconnect !== undefined && !(await link.db.ownsLogin(link.userId, reconnect))) {
      throw new HttpError(404, 'not_found');
    }
    const url = await link.api.connectUrl({
      reconnect,
      customRedirect: new URL(RETURN_PATH, request.url).toString(),
    });
    return json({ url });
  };
}

export const connectRoute = handler(
  { route: 'snaptrade.connect', methods: ['POST'] },
  createConnectHandler(defaultLinkingDeps),
);

export default { fetch: connectRoute };
