// GET or POST /api/v1/cron/deletions (spec-account-linking §5.8).
//
// The daily retry of profile deletions that didn't finish, so no profile stays
// half-deleted and SnapTrade doesn't keep the connections. Vercel Cron calls it
// with `Authorization: Bearer <CRON_SECRET>`; POST is accepted for a run by hand.
// The user IDs come from deletion_requests, which only DELETE /api/v1/me writes
// (for its verified caller). Each is retried with the same steps as the route
// (api/_lib/deletion.ts). A user who is still blocked (the only owner of a
// shared household) stays recorded as deletion_blocked.
//
// The response carries counts and fixed codes only, never user IDs.
//
// Responses: 200 { ok, pending, deleted, failed, errors } | 401 cron_unauthorized |
//            503 db_unavailable.

import { bearerToken } from '../../_lib/auth.js';
import { isCronRequest } from '../../_lib/cronAuth.js';
import { defaultDeletionDeps, deleteProfile, failureCode, type DeletionDeps } from '../../_lib/deletion.js';
import { env } from '../../_lib/env.js';
import { HttpError } from '../../_lib/errors.js';
import { handler, json, type RequestContext } from '../../_lib/handler.js';

export interface DeletionCronDeps extends DeletionDeps {
  cronSecret(): string | undefined;
}

/** At most this many a run; the rest wait for the next day (least recently tried first). */
export const MAX_PER_RUN = 25;

export function createDeletionCronHandler(deps: DeletionCronDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    let token: string | null;
    try {
      token = bearerToken(request);
    } catch {
      token = null;
    }
    if (!isCronRequest(token, deps.cronSecret())) throw new HttpError(401, 'cron_unauthorized');

    const pending = await deps.store().pending(MAX_PER_RUN);
    let deleted = 0;
    const errors: Record<string, number> = {};
    for (const userId of pending) {
      try {
        await deleteProfile(userId, deps);
        deleted++;
      } catch (err) {
        const code = failureCode(err);
        errors[code] = (errors[code] ?? 0) + 1;
      }
    }
    const failed = pending.length - deleted;
    if (failed > 0) ctx.setErrorCode('deletion_retry_failed');
    return json({ ok: failed === 0, pending: pending.length, deleted, failed, errors });
  };
}

export const deletionCronRoute = handler(
  { route: 'cron.deletions', methods: ['GET', 'POST'] },
  createDeletionCronHandler({ ...defaultDeletionDeps, cronSecret: () => env.cronSecret() }),
);

export default { fetch: deletionCronRoute };
