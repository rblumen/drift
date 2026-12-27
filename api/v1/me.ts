// DELETE /api/v1/me (spec-account-linking §5.8, §6, §6.4).
//
// Deletes the caller's Drift user profile and all their data. The caller comes
// from the verified token, and the database confirms the session (MFA
// included) before anything is touched. While the caller is the only owner of a
// household that has other members, nothing is deleted and the answer lists
// those households (spec-households R8.4): the caller hands over ownership or
// deletes the household first (set_member_role / delete_household, as the user).
//
// The steps and their order are in api/_lib/deletion.ts. If SnapTrade fails,
// nothing else is deleted and the request can be repeated; a daily job retries
// it as well (api/_lib/cron/deletions.ts, served at /api/v1/cron/deletions).
//
// Responses: 200 { ok: true } | 401 auth_missing / auth_invalid / session_ended |
//            403 mfa_required | 409 { error: 'deletion_blocked', households } |
//            429 rate_limited | 500 snaptrade_user_unsupported |
//            502/503 snaptrade_* | 503 db_unavailable / auth_unavailable / rate_limit_unavailable.

import type { SupabaseClient } from '@supabase/supabase-js';
import { bearerToken, verifyAccessToken } from '../_lib/auth.js';
import { dbError } from '../_lib/dbError.js';
import { defaultDeletionDeps, deleteProfile, type DeletionDeps } from '../_lib/deletion.js';
import { HttpError } from '../_lib/errors.js';
import { handler, json, type RequestContext } from '../_lib/handler.js';
import { enforceUserRateLimit, type RateLimitRule } from '../_lib/rateLimit.js';
import { userClient } from '../_lib/supabase.js';

export interface Blocker { householdId: string; name: string }

/** Reads made as the caller (RLS and the RPCs' own checks apply). */
export interface MeDb {
  requireSession(): Promise<string>;
  deletionBlockers(): Promise<Blocker[]>;
}

export interface MeDeps extends DeletionDeps {
  verifyToken(token: string): Promise<{ userId: string }>;
  db(accessToken: string): MeDb;
  limit(userId: string, rule: RateLimitRule): Promise<void>;
}

export const DELETE_ME_RULE: RateLimitRule = { route: 'me.delete', windowSeconds: 600, max: 10 };

export function supabaseMeDb(client: SupabaseClient): MeDb {
  return {
    async requireSession() {
      const { data, error } = await client.rpc('require_session');
      if (error) throw dbError(error);
      return String(data);
    },
    async deletionBlockers() {
      const { data, error } = await client.rpc('deletion_blockers');
      if (error) throw dbError(error);
      return ((data ?? []) as { household_id: string; name: string }[])
        .map(r => ({ householdId: r.household_id, name: r.name }));
    },
  };
}

export function createDeleteMeHandler(deps: MeDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    const token = bearerToken(request);
    if (token === null) throw new HttpError(401, 'auth_missing');
    const { userId } = await deps.verifyToken(token);
    ctx.setUserId(userId);
    const db = deps.db(token);
    if ((await db.requireSession()) !== userId) throw new HttpError(401, 'auth_invalid');
    await deps.limit(userId, DELETE_ME_RULE);

    const blockers = await db.deletionBlockers();
    if (blockers.length > 0) {
      ctx.setErrorCode('deletion_blocked');
      return json({ error: 'deletion_blocked', households: blockers }, 409);
    }
    await deleteProfile(userId, deps);
    return json({ ok: true });
  };
}

export const defaultMeDeps: MeDeps = {
  ...defaultDeletionDeps,
  verifyToken: token => verifyAccessToken(token),
  db: token => supabaseMeDb(userClient(token)),
  limit: (userId, rule) => enforceUserRateLimit(userId, rule),
};

export const deleteMeRoute = handler({ route: 'me.delete', methods: ['DELETE'] }, createDeleteMeHandler(defaultMeDeps));

export default { fetch: deleteMeRoute };
