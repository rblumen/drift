// SnapTrade access for api/v1/snaptrade/* (spec-account-linking §6, §6.4, D3, D4).
//
// Personal-key mode only (alpha and beta): the key itself is the SnapTrade user,
// so calls carry no userId or userSecret, and only the Drift user named by
// SNAPTRADE_PERSONAL_OWNER may link. Set by SNAPTRADE_MODE=personal.
// Unset means linking is off: previews and local dev have no SnapTrade keys
// (D19: real brokerage data only in production), and every route answers
// 403 linking_unavailable.
//
// Commercial mode (one SnapTrade user per Drift user, credentials in
// `snaptrade_users`) is deliberately not built: it is M9's, and #286 deferred
// it along with how its credentials are read (preferably caller-scoped RPCs
// rather than the secret key). SNAPTRADE_MODE=commercial is a configuration
// error until then.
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

export type SnapTradeMode = 'personal';

export interface ConnectOptions {
  /** A brokerage authorization ID to re-authenticate instead of adding a new one. */
  reconnect?: string;
  /** Where the portal sends the browser when it's done. */
  customRedirect?: string;
}

/** The SnapTrade calls Drift makes. Routes depend on this, so tests can mock it. */
export interface SnapTradeApi {
  /** A one-time portal URL for a read-only connection. */
  connectUrl(opts?: ConnectOptions): Promise<string>;
  listConnections(): Promise<SnapTradeConnection[]>;
  listAccounts(): Promise<SnapTradeAccount[]>;
  positions(accountId: string): Promise<SnapTradePositionsResponse>;
  balances(accountId: string): Promise<SnapTradeBalance[]>;
  /** Removes a connection; resolves false when SnapTrade has no such connection. */
  deleteConnection(connectionId: string): Promise<boolean>;
}

/** The configured mode, or null when linking is off. Any other value is a
 *  configuration error (500 config_invalid), not a silent "off". */
export function snaptradeMode(): SnapTradeMode | null {
  const raw = env.snaptradeMode()?.toLowerCase();
  if (raw === undefined) return null;
  if (raw === 'personal') return raw;
  throw new HttpError(500, 'config_invalid', 'SNAPTRADE_MODE must be personal (commercial mode is M9)');
}

/**
 * The mode the caller may link under, or 403 linking_unavailable: linking is off
 * here, or the caller isn't the key's owner. No owner configured lets nobody in.
 */
export function requireLinkingAccess(
  userId: string,
  mode: SnapTradeMode | null = snaptradeMode(),
  personalOwner: string | undefined = env.snaptradePersonalOwner(),
): SnapTradeMode {
  if (mode === null || personalOwner === undefined || personalOwner !== userId) {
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

/** A SnapTrade failure as an HttpError with a fixed code (no SnapTrade text).
 *  A missing key is rethrown as is: configuration, not a SnapTrade failure. */
export function snapTradeHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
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
export function createSnapTradeApi(): SnapTradeApi {
  let client: Snaptrade<ReturnType<typeof SnaptradeAuth.personalApiKey>> | null = null;
  const sdk = () => {
    client ??= new Snaptrade({
      auth: SnaptradeAuth.personalApiKey({
        clientId: env.snaptradeClientId(),
        consumerKey: env.snaptradeConsumerKey(),
      }),
    });
    return client;
  };

  return {
    async connectUrl(opts = {}) {
      const data = await call(() => sdk().authentication.loginSnapTradeUser({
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
    async listConnections() {
      return asArray<SnapTradeConnection>(await call(() => sdk().connections.listBrokerageAuthorizations({})));
    },
    async listAccounts() {
      return asArray<SnapTradeAccount>(await call(() => sdk().accountInformation.listUserAccounts({})));
    },
    async positions(accountId) {
      const data = await call(() => sdk().accountInformation.getAllAccountPositions({ accountId }));
      return (data ?? {}) as SnapTradePositionsResponse;
    },
    async balances(accountId) {
      return asArray<SnapTradeBalance>(await call(() => sdk().accountInformation.getUserAccountBalance({ accountId })));
    },
    async deleteConnection(connectionId) {
      try {
        await sdk().connections.deleteConnection({ connectionId });
        return true;
      } catch (err) {
        if (snapTradeStatus(err) === 404) return false;
        throw snapTradeHttpError(err);
      }
    },
  };
}

/** SnapTrade connection IDs are UUIDs; accept a conservative superset. */
export const CONNECTION_ID = /^[A-Za-z0-9-]{1,64}$/;
