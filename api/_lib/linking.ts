// Shared setup for api/v1/snaptrade/* (spec-account-linking §6, §6.4).
//
// Every linking route: verify the caller's token, check linking access (linking
// on, and the caller is the personal key's owner), have the database confirm the
// session (MFA included), apply the caller's rate limit on routes that call
// SnapTrade (LINKING_RATE_RULES), then act. Reads run as the caller under RLS; synced rows
// are written only through brokerageWriter.ts, for the verified caller (D7, D18).

import type { SupabaseClient } from '@supabase/supabase-js';
import { bearerToken, verifyAccessToken } from './auth.js';
import { brokerageWriter, type BrokerageWriter } from './brokerageWriter.js';
import { dbError } from './dbError.js';
import { HttpError } from './errors.js';
import type { RequestContext } from './handler.js';
import {
  createSnapTradeApi,
  requireLinkingAccess,
  snaptradeMode,
  type SnapTradeApi,
  type SnapTradeMode,
} from './snaptrade.js';
import { env } from './env.js';
import { enforceUserRateLimit, type RateLimitRule } from './rateLimit.js';
import { userClient } from './supabase.js';

/** A brokerage login as the routes return it: no account names or numbers. */
export interface LoginSummary {
  id: string;
  institution: string;
  status: 'ok' | 'needs_reauth' | 'error';
  created_at: string;
  accounts: number;
  /** Oldest last_synced_at among the login's accounts, or null if never synced. */
  last_synced_at: string | null;
}

/** Database reads the linking routes make, as the caller. */
export interface LinkingDb {
  /** The caller's own logins (not other members' logins visible through a household). */
  ownLogins(userId: string): Promise<LoginSummary[]>;
  ownsLogin(userId: string, loginId: string): Promise<boolean>;
  /** require_session: the caller's user ID; throws 403 mfa_required when a second
   *  sign-in step is still owed. SnapTrade calls bypass RLS, so routes ask first. */
  requireSession(): Promise<string>;
}

export interface LinkingDeps {
  verifyToken(token: string): Promise<{ userId: string }>;
  mode(): SnapTradeMode | null;
  personalOwner(): string | undefined;
  api(): SnapTradeApi;
  db(accessToken: string): LinkingDb;
  /** Writes synced rows for one verified user (secret key). */
  writer(userId: string): BrokerageWriter;
  /** Per-user rate limit; throws 429 rate_limited (503 when it can't check). */
  limit(userId: string, rule: RateLimitRule): Promise<void>;
}

/** Per-user limits on the linking routes that call SnapTrade (§6). Generous: a
 *  person never meets them; they cap a stolen session or a runaway client. Sync
 *  also has begin_sync's cooldown; this is the backstop. Connect and reconnect
 *  share one bucket (one route). */
export const LINKING_RATE_RULES = {
  connect: { route: 'snaptrade.connect', windowSeconds: 600, max: 10 },
  remove: { route: 'snaptrade.connections.delete', windowSeconds: 600, max: 20 },
  sync: { route: 'snaptrade.sync', windowSeconds: 3600, max: 30 },
} as const satisfies Record<string, RateLimitRule>;

export interface LinkingContext {
  userId: string;
  api: SnapTradeApi;
  db: LinkingDb;
  writer: BrokerageWriter;
  /** The caller's verified access token, for other caller-scoped clients. */
  accessToken: string;
}

/** Authenticate the caller and check linking access; 401 / 403 otherwise. With a
 *  `rule`, then apply the caller's rate limit (429), before any SnapTrade call. */
export async function linkingContext(
  request: Request,
  ctx: RequestContext,
  deps: LinkingDeps,
  rule?: RateLimitRule,
): Promise<LinkingContext> {
  const token = bearerToken(request);
  if (token === null) throw new HttpError(401, 'auth_missing');
  const { userId } = await deps.verifyToken(token);
  ctx.setUserId(userId);
  requireLinkingAccess(userId, deps.mode(), deps.personalOwner());
  const db = deps.db(token);
  if ((await db.requireSession()) !== userId) throw new HttpError(401, 'auth_invalid');
  if (rule !== undefined) await deps.limit(userId, rule);
  return { userId, api: deps.api(), db, writer: deps.writer(userId), accessToken: token };
}

export function supabaseLinkingDb(client: SupabaseClient): LinkingDb {
  return {
    async ownLogins(userId) {
      const { data, error } = await client
        .from('brokerage_logins')
        .select('id, institution, status, created_at, linked_accounts(last_synced_at)')
        .eq('user_id', userId)
        .order('created_at', { ascending: true });
      if (error) throw dbError(error);
      type Row = {
        id: string; institution: string; status: LoginSummary['status']; created_at: string;
        linked_accounts: { last_synced_at: string | null }[] | null;
      };
      return ((data ?? []) as Row[]).map(r => {
        const accounts = r.linked_accounts ?? [];
        const times = accounts.map(a => a.last_synced_at);
        const lastSynced = times.length === 0 || times.some(t => t === null)
          ? null
          : times.reduce((min, t) => (t! < min! ? t : min));
        return {
          id: r.id,
          institution: r.institution,
          status: r.status,
          created_at: r.created_at,
          accounts: accounts.length,
          last_synced_at: lastSynced,
        };
      });
    },
    async ownsLogin(userId, loginId) {
      const { data, error } = await client
        .from('brokerage_logins')
        .select('id')
        .eq('id', loginId)
        .eq('user_id', userId)
        .maybeSingle();
      if (error) throw dbError(error);
      return data !== null;
    },
    async requireSession() {
      const { data, error } = await client.rpc('require_session');
      if (error) throw dbError(error);
      return String(data);
    },
  };
}

export const defaultLinkingDeps: LinkingDeps = {
  verifyToken: token => verifyAccessToken(token),
  mode: () => snaptradeMode(),
  personalOwner: () => env.snaptradePersonalOwner(),
  api: () => createSnapTradeApi(),
  db: token => supabaseLinkingDb(userClient(token)),
  writer: userId => brokerageWriter(userId),
  limit: (userId, rule) => enforceUserRateLimit(userId, rule),
};
