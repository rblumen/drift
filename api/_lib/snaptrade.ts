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
// it along with how its credentials are read. SNAPTRADE_MODE=commercial is a configuration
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
  if (status === 404) return new HttpError(502, 'snaptrade_not_found');
  if (status === 401 || status === 403) return new HttpError(502, 'snaptrade_auth_failed');
  return new HttpError(502, 'snaptrade_unavailable');
}

async function call(fn: () => Promise<{ data: unknown; status: number }>): Promise<unknown> {
  let res: { data: unknown; status: number };
  try {
    res = await fn();
  } catch (err) {
    throw snapTradeHttpError(err);
  }
  if (res.status === 429) throw new HttpError(503, 'snaptrade_rate_limited');
  return res.data;
}

/** A reply of the wrong shape is a failed read, never "nothing there": treating it
 *  as empty would wipe an account's stored holdings. */
function list<T>(v: unknown): T[] {
  if (!Array.isArray(v)) throw new HttpError(502, 'snaptrade_unavailable');
  return v as T[];
}

/** Per call; the SDK sets none, so a stalled call would hang the function. */
export const CALL_TIMEOUT_MS = 10_000;

/** The SDK-backed implementation. The client is built on first use, so a route
 *  that answers 403 never needs the keys. `opts` is for tests. */
export function createSnapTradeApi(opts: { basePath?: string; timeoutMs?: number } = {}): SnapTradeApi {
  let client: Snaptrade<ReturnType<typeof SnaptradeAuth.personalApiKey>> | null = null;
  const sdk = () => {
    client ??= new Snaptrade({
      auth: SnaptradeAuth.personalApiKey({
        clientId: env.snaptradeClientId(),
        consumerKey: env.snaptradeConsumerKey(),
      }),
      ...(opts.basePath ? { basePath: opts.basePath } : {}),
      baseOptions: {
        timeout: opts.timeoutMs ?? CALL_TIMEOUT_MS,
        // The SDK retries a rejected 429 for 35 s, then throws an error with no
        // status. Letting 429 resolve skips that; call() turns it into a code.
        validateStatus: (s: number) => (s >= 200 && s < 300) || s === 429,
      },
    });
    return client;
  };

  return {
    async connectUrl(connect = {}) {
      const data = await call(() => sdk().authentication.loginSnapTradeUser({
        connectionType: 'read',
        ...(connect.reconnect ? { reconnect: connect.reconnect } : {}),
        ...(connect.customRedirect ? { customRedirect: connect.customRedirect } : {}),
      }));
      const url = (data as { redirectURI?: unknown } | null)?.redirectURI;
      if (typeof url !== 'string' || !url.startsWith('https://')) {
        throw new HttpError(502, 'snaptrade_unavailable');
      }
      return url;
    },
    async listConnections() {
      return list<SnapTradeConnection>(await call(() => sdk().connections.listBrokerageAuthorizations({})));
    },
    async listAccounts() {
      return list<SnapTradeAccount>(await call(() => sdk().accountInformation.listUserAccounts({})));
    },
    async positions(accountId) {
      const data = await call(() => sdk().accountInformation.getAllAccountPositions({ accountId }));
      list((data as SnapTradePositionsResponse | null)?.results);
      return data as SnapTradePositionsResponse;
    },
    async balances(accountId) {
      return list<SnapTradeBalance>(await call(() => sdk().accountInformation.getUserAccountBalance({ accountId })));
    },
    async deleteConnection(connectionId) {
      try {
        await call(() => sdk().connections.deleteConnection({ connectionId }));
        return true;
      } catch (err) {
        if (err instanceof HttpError && err.code === 'snaptrade_not_found') return false;
        throw err;
      }
    },
  };
}

/** SnapTrade connection IDs are UUIDs; accept a conservative superset. Lower case
 *  only: stored IDs compare case-sensitively, so another spelling would miss. */
export const CONNECTION_ID = /^[a-z0-9-]{1,64}$/;
