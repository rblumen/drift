// Shared setup for api/v1/snaptrade/* (spec-account-linking §6, §6.4).
//
// Every linking route: verify the caller's token, check linking access (mode and,
// in personal mode, the one owner), then act. Database work runs as the caller
// (D18) through the linker-only RPCs and RLS-scoped reads; nothing here uses the
// secret key except the commercial-mode credentials in snaptradeUsers.ts.

import type { SupabaseClient } from '@supabase/supabase-js';
import { bearerToken, verifyAccessToken } from './auth.js';
import { HttpError } from './errors.js';
import type { RequestContext } from './handler.js';
import {
  createSnapTradeApi,
  requireLinkingAccess,
  snaptradeMode,
  type SnapTradeApi,
  type SnapTradeCreds,
  type SnapTradeMode,
} from './snaptrade.js';
import { snapTradeCreds } from './snaptradeUsers.js';
import { env } from './env.js';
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

/** Database calls the linking routes make, as the caller. */
export interface LinkingDb {
  /** The caller's own logins (not other members' logins visible through a household). */
  ownLogins(userId: string): Promise<LoginSummary[]>;
  ownsLogin(userId: string, loginId: string): Promise<boolean>;
  /** delete_brokerage_login: true when a row was removed. */
  deleteLogin(loginId: string): Promise<boolean>;
}

export interface LinkingDeps {
  verifyToken(token: string): Promise<{ userId: string }>;
  mode(): SnapTradeMode | null;
  personalOwner(): string | undefined;
  api(mode: SnapTradeMode): SnapTradeApi;
  creds(mode: SnapTradeMode, userId: string, api: SnapTradeApi, opts: { create: boolean }): Promise<SnapTradeCreds>;
  db(accessToken: string): LinkingDb;
}

export interface LinkingContext {
  userId: string;
  mode: SnapTradeMode;
  api: SnapTradeApi;
  db: LinkingDb;
  /** Resolved on first use: commercial mode may register a user (connect only). */
  creds(opts?: { create?: boolean }): Promise<SnapTradeCreds>;
}

/** Authenticate the caller and check linking access; 401 / 403 otherwise. */
export async function linkingContext(
  request: Request,
  ctx: RequestContext,
  deps: LinkingDeps,
): Promise<LinkingContext> {
  const token = bearerToken(request);
  if (token === null) throw new HttpError(401, 'auth_missing');
  const { userId } = await deps.verifyToken(token);
  ctx.setUserId(userId);
  const mode = requireLinkingAccess(userId, deps.mode(), deps.personalOwner());
  const api = deps.api(mode);
  let cached: Promise<SnapTradeCreds> | null = null;
  return {
    userId,
    mode,
    api,
    db: deps.db(token),
    creds: (opts = {}) => (cached ??= deps.creds(mode, userId, api, { create: opts.create === true })),
  };
}

/** Map a Postgres error from an RPC to a fixed code. */
export function dbError(error: { code?: string } | null): HttpError {
  if (error?.code === '42501') return new HttpError(403, 'forbidden');
  if (error?.code === '22023') return new HttpError(400, 'invalid_request');
  return new HttpError(503, 'db_unavailable');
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
    async deleteLogin(loginId) {
      const { data, error } = await client.rpc('delete_brokerage_login', { p_login_id: loginId });
      if (error) throw dbError(error);
      return data === true;
    },
  };
}

export const defaultLinkingDeps: LinkingDeps = {
  verifyToken: token => verifyAccessToken(token),
  mode: () => snaptradeMode(),
  personalOwner: () => env.snaptradePersonalOwner(),
  api: mode => createSnapTradeApi(mode),
  creds: (mode, userId, api, opts) => snapTradeCreds(mode, userId, api, opts),
  db: token => supabaseLinkingDb(userClient(token)),
};
