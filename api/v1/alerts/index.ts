// GET /api/v1/alerts (spec-account-linking §5.13, §6).
//
// The caller's drift alert settings, one per portfolio at most, with what the
// daily check last found. Alpha: the personal key's owner only.
//
// Responses: 200 { alerts } | 401 | 403 alerts_unavailable / mfa_required |
//            429 rate_limited | 503 db_unavailable / rate_limit_unavailable.

import { ALERT_RATE_RULES, alertsContext, defaultAlertsDeps, type AlertsDeps } from '../../_lib/alerts.js';
import { handler, json, type RequestContext } from '../../_lib/handler.js';

export function createListAlertsHandler(deps: AlertsDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    const { userId, db } = await alertsContext(request, ctx, deps, ALERT_RATE_RULES.read);
    return json({ alerts: await db.list(userId) });
  };
}

export const listAlertsRoute = handler(
  { route: 'alerts.list', methods: ['GET'] },
  createListAlertsHandler(defaultAlertsDeps),
);

export default { fetch: listAlertsRoute };
