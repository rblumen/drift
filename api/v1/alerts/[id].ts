// PUT and DELETE /api/v1/alerts/:portfolioId (spec-account-linking §5.13, §6).
//
// The caller's alert for one portfolio. PUT creates it or replaces its settings:
//   { enabled, schedule: 'daily'|'weekly'|'monthly', day, rule, windowDays, minDays }
// `day` is a weekday 0–6 (weekly) or a day of the month 1–28 (monthly), and is
// ignored for daily. DELETE removes it, with its episodes. Pausing is
// `enabled: false`, which keeps the row.
//
// The path names the portfolio, not the alert: a user has at most one alert per
// portfolio (a unique index), and they can't choose an alert's ID.
//
// Responses: 200 { alert } | 200 { ok, removed } | 400 invalid_request | 401 |
//            403 alerts_unavailable / mfa_required / forbidden (not your portfolio) |
//            429 rate_limited | 503 db_unavailable / rate_limit_unavailable.

import {
  ALERT_RATE_RULES, alertsContext, defaultAlertsDeps, parseAlertInput, uuidFromPath, type AlertsDeps,
} from '../../_lib/alerts.js';
import { readJsonBody } from '../../_lib/body.js';
import { handler, json, type RequestContext } from '../../_lib/handler.js';

const MAX_BODY = 1024;

export function createAlertHandler(deps: AlertsDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    const { userId, db } = await alertsContext(request, ctx, deps, ALERT_RATE_RULES.write);
    const portfolioId = uuidFromPath(request, '/api/v1/alerts/');
    if (request.method === 'DELETE') {
      return json({ ok: true, removed: await db.remove(userId, portfolioId) });
    }
    const input = parseAlertInput(await readJsonBody(request, MAX_BODY));
    return json({ alert: await db.save(userId, portfolioId, input) });
  };
}

export const alertRoute = handler(
  { route: 'alerts.item', methods: ['PUT', 'DELETE'] },
  createAlertHandler(defaultAlertsDeps),
);

export default { fetch: alertRoute };
