// GET /api/v1/portfolios/:id/history?from=YYYY-MM-DD&to=YYYY-MM-DD
// (spec-account-linking §5.14, §6).
//
// The portfolio's daily drift snapshots, oldest first: per asset class, its
// weight, target, band and drift. Weights only; no dollar values exist in the
// table. Read as the caller, so RLS decides whether the portfolio is theirs to
// see. Alpha: the personal key's owner only. At most 1,100 days per request
// (the latest ones in the range).
//
// Responses: 200 { snapshots } | 400 invalid_request | 401 |
//            403 alerts_unavailable / mfa_required | 404 not_found |
//            429 rate_limited | 503 db_unavailable / rate_limit_unavailable.

import {
  ALERT_RATE_RULES, alertsContext, dateParam, defaultAlertsDeps, uuidFromPath, type AlertsDeps,
} from '../../../_lib/alerts.js';
import { badRequest, HttpError } from '../../../_lib/errors.js';
import { handler, json, type RequestContext } from '../../../_lib/handler.js';

export function createHistoryHandler(deps: AlertsDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    const { db } = await alertsContext(request, ctx, deps, ALERT_RATE_RULES.read);
    const portfolioId = uuidFromPath(request, '/api/v1/portfolios/', '/history');
    const from = dateParam(request, 'from');
    const to = dateParam(request, 'to');
    if (from !== null && to !== null && from > to) throw badRequest();
    const snapshots = await db.history(portfolioId, from, to);
    if (snapshots === null) throw new HttpError(404, 'not_found');
    return json({ snapshots });
  };
}

export const historyRoute = handler(
  { route: 'portfolios.history', methods: ['GET'] },
  createHistoryHandler(defaultAlertsDeps),
);

export default { fetch: historyRoute };
