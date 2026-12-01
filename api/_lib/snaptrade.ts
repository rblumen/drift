// SnapTrade access for api/v1/snaptrade/* (spec-account-linking §6, §6.4, D3, D4).
//
// Two modes, set by SNAPTRADE_MODE:
//   personal    the key itself is the SnapTrade user: calls carry no userId or
//               userSecret, and only the Drift user named by
//               SNAPTRADE_PERSONAL_OWNER may link (alpha and beta).
//   commercial  one SnapTrade user per Drift user, registered on first connect,
//               credentials in `snaptrade_users` (M9; kept behind tests).
// Unset means linking is off: previews and local dev have no SnapTrade keys
// (D19: real brokerage data only in production), and every route answers
// 403 linking_unavailable.
//
// Read-only (D4): the portal is opened with connectionType 'read', and this
// module wraps only the read and connection-management calls. Trading calls are
// never referenced (api/_tests/guards.test.ts greps for them).
//
// Errors from SnapTrade become HttpErrors with fixed codes. SDK errors carry the
// signed request config, so they are never logged or passed on.

import { Snaptrade, SnaptradeAuth } from 'snaptrade-typescript-sdk';
import type {
  SnapTradeAccount,
  SnapTradeBalance,
  SnapTradeConnection,
  SnapTradePositionsResponse,
} from '../../src/ingest/adapters/snaptrade.js';
import { env, MissingEnvError } from './env.js';
import { HttpError } from './errors.js';

export type SnapTradeMode = 'personal' | 'commercial';

/** SnapTrade user credentials: null in personal mode (the key is the user). */
export type SnapTradeCreds = { userId: string; userSecret: string } | null;

export interface ConnectOptions {
  /** A brokerage authorization ID to re-authenticate instead of adding a new one. */
  reconnect?: string;
  /** Where the portal sends the browser when it's done. */
  customRedirect?: string;
}

/** The SnapTrade calls Drift makes. Routes depend on this, so tests can mock it. */
export interface SnapTradeApi {
  /** A one-time portal URL for a read-only connection. */
  connectUrl(creds: SnapTradeCreds, opts?: ConnectOptions): Promise<string>;
  listConnections(creds: SnapTradeCreds): Promise<SnapTradeConnection[]>;
  listAccounts(creds: SnapTradeCreds): Promise<SnapTradeAccount[]>;
  positions(creds: SnapTradeCreds, accountId: string): Promise<SnapTradePositionsResponse>;
  balances(creds: SnapTradeCreds, accountId: string): Promise<SnapTradeBalance[]>;
  /** Removes a connection; resolves false when SnapTrade has no such connection. */
  deleteConnection(creds: SnapTradeCreds, connectionId: string): Promise<boolean>;
  /** Commercial mode only. */
  registerUser(snaptradeUserId: string): Promise<{ userId: string; userSecret: string }>;
}

/** The configured mode, or null when linking is off. An unknown value is a
 *  configuration error (500 config_invalid), not a silent "off". */
export function snaptradeMode(): SnapTradeMode | null {
  const raw = env.snaptradeMode()?.toLowerCase();
  if (raw === undefined) return null;
  if (raw === 'personal' || raw === 'commercial') return raw;
  throw new HttpError(500, 'config_invalid', 'SNAPTRADE_MODE must be personal or commercial');
}

/**
 * The mode the caller may link under, or 403 linking_unavailable: linking is off
 * here, or (personal mode) the caller isn't the key's owner. Personal mode with
 * no owner configured lets nobody in.
 */
export function requireLinkingAccess(
  userId: string,
  mode: SnapTradeMode | null = snaptradeMode(),
  personalOwner: string | undefined = env.snaptradePersonalOwner(),
): SnapTradeMode {
  if (mode === null) throw new HttpError(403, 'linking_unavailable');
  if (mode === 'personal' && (personalOwner === undefined || personalOwner !== userId)) {
    throw new HttpError(403, 'linking_unavailable');
  }
  return mode;
}

/** Status of a failed SnapTrade call, if the error carries one. */
export function snapTradeStatus(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const e = err as { status?: unknown; response?: { status?: unknown } };
  const status = e.status ?? e.response?.status;
  return typeof status === 'number' ? status : undefined;
}

/** A SnapTrade failure as an HttpError with a fixed code (no SnapTrade text). */
export function snapTradeHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  // Missing keys are configuration, not a SnapTrade failure: let the handler say so.
  if (err instanceof MissingEnvError) throw err;
  const status = snapTradeStatus(err);
  if (status === 429) return new HttpError(503, 'snaptrade_rate_limited');
  if (status === 401 || status === 403) return new HttpError(502, 'snaptrade_auth_failed');
  return new HttpError(502, 'snaptrade_unavailable');
}

async function call<T>(fn: () => Promise<{ data: T }>): Promise<T> {
  try {
    return (await fn()).data;
  } catch (err) {
    throw snapTradeHttpError(err);
  }
}

const asArray = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

/** The SDK-backed implementation. The client is built on first use, so a route
 *  that answers 403 never needs the keys. */
export function createSnapTradeApi(mode: SnapTradeMode): SnapTradeApi {
  // The SDK types each call's arguments per auth mode; Drift picks the mode at
  // runtime, so the client is typed loosely here and the creds spread decides.
  type LooseClient = {
    authentication: {
      loginSnapTradeUser(a: Record<string, unknown>): Promise<{ data: unknown }>;
      registerSnapTradeUser(a: Record<string, unknown>): Promise<{ data: unknown }>;
    };
    connections: {
      listBrokerageAuthorizations(a: Record<string, unknown>): Promise<{ data: unknown }>;
      deleteConnection(a: Record<string, unknown>): Promise<{ data: unknown }>;
    };
    accountInformation: {
      listUserAccounts(a: Record<string, unknown>): Promise<{ data: unknown }>;
      getAllAccountPositions(a: Record<string, unknown>): Promise<{ data: unknown }>;
      getUserAccountBalance(a: Record<string, unknown>): Promise<{ data: unknown }>;
    };
  };
  let client: LooseClient | null = null;
  const sdk = (): LooseClient => {
    if (client) return client;
    const clientId = env.snaptradeClientId();
    const consumerKey = env.snaptradeConsumerKey();
    const auth = mode === 'commercial'
      ? SnaptradeAuth.commercialApiKey({ clientId, consumerKey })
      : SnaptradeAuth.personalApiKey({ clientId, consumerKey });
    client = new Snaptrade({ auth }) as unknown as LooseClient;
    return client;
  };
  const who = (creds: SnapTradeCreds): Record<string, unknown> => {
    if (mode === 'personal') return {};
    if (creds === null) throw new HttpError(500, 'snaptrade_user_missing');
    return { userId: creds.userId, userSecret: creds.userSecret };
  };

  return {
    async connectUrl(creds, opts = {}) {
      const data = await call(() => sdk().authentication.loginSnapTradeUser({
        ...who(creds),
        connectionType: 'read',
        ...(opts.reconnect ? { reconnect: opts.reconnect } : {}),
        ...(opts.customRedirect ? { customRedirect: opts.customRedirect } : {}),
      }));
      const url = (data as { redirectURI?: unknown } | null)?.redirectURI;
      if (typeof url !== 'string' || !url.startsWith('https://')) {
        throw new HttpError(502, 'snaptrade_unavailable');
      }
      return url;
    },
    async listConnections(creds) {
      return asArray<SnapTradeConnection>(
        await call(() => sdk().connections.listBrokerageAuthorizations({ ...who(creds) })),
      );
    },
    async listAccounts(creds) {
      return asArray<SnapTradeAccount>(
        await call(() => sdk().accountInformation.listUserAccounts({ ...who(creds) })),
      );
    },
    async positions(creds, accountId) {
      const data = await call(() => sdk().accountInformation.getAllAccountPositions({ ...who(creds), accountId }));
      return (data ?? {}) as SnapTradePositionsResponse;
    },
    async balances(creds, accountId) {
      return asArray<SnapTradeBalance>(
        await call(() => sdk().accountInformation.getUserAccountBalance({ ...who(creds), accountId })),
      );
    },
    async deleteConnection(creds, connectionId) {
      try {
        await sdk().connections.deleteConnection({ ...who(creds), connectionId });
        return true;
      } catch (err) {
        if (snapTradeStatus(err) === 404) return false;
        throw snapTradeHttpError(err);
      }
    },
    async registerUser(snaptradeUserId) {
      if (mode !== 'commercial') throw new HttpError(500, 'snaptrade_mode_mismatch');
      const data = await call(() => sdk().authentication.registerSnapTradeUser({ userId: snaptradeUserId }));
      const d = data as { userId?: unknown; userSecret?: unknown } | null;
      if (typeof d?.userId !== 'string' || typeof d.userSecret !== 'string') {
        throw new HttpError(502, 'snaptrade_unavailable');
      }
      return { userId: d.userId, userSecret: d.userSecret };
    },
  };
}

/** SnapTrade connection IDs are UUIDs; accept a conservative superset. */
export const CONNECTION_ID = /^[A-Za-z0-9-]{1,64}$/;
