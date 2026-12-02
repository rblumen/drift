// POST /api/v1/snaptrade/sync (spec-account-linking §5.5 step 3, §6, §6.2, §6.3).
//
// Body (optional): { trigger?: 'manual' | 'auto_on_open', portfolioId?: <uuid> }
//
// 1. begin_sync takes a 2-minute lease in `sync_runs`. If the caller already has
//    a running run whose lease hasn't expired, answer 409 sync_in_progress. A
//    run that was killed mid-way (function timeout, crash) never finishes, but
//    its lease expires and stops blocking the next sync.
// 2. List the connections and accounts, then fetch positions and balances per
//    account, 4 accounts at a time (never the deprecated getUserHoldings, §6.3).
//    The 45 s time budget (§6.2) is checked before each account starts; accounts
//    not started when it runs out go first in the next sync (status `partial`).
//    A rate limit also stops the run.
// 3. normalizeSnapTrade; the server writes logins and accounts
//    (upsert_brokerage_data, skipping connections the user removed), then
//    replace_holdings for each account that normalized cleanly, which also moves
//    its last_synced_at. An account whose
//    positions or balances are missing keeps its stored holdings, so a partial
//    fetch never empties an account.
// 4. finish_sync with counts and a fixed error code: never amounts, tickers,
//    names or SnapTrade text (§4.2 sync_runs, §8).
// 5. Return the caller's linked accounts and holdings as now stored, plus the
//    run, so the panel updates without a second request.
//
// A connection SnapTrade reports as disabled is stored as `needs_reauth`, and one it
// no longer lists as `error` (its holdings are kept). A connection the user removed
// is skipped until SnapTrade finishes deleting it (`removal_pending`).
// Duplicate-account suggestions are M5b's (#286).
//
// Responses: 200 { run, accounts, holdings } | 400 invalid_request | 401 |
//            403 linking_unavailable / mfa_required / forbidden | 409 sync_in_progress |
//            502/503 snaptrade_* | 503 db_unavailable.

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  normalizeSnapTrade,
  type BrokerageLoginRow,
  type HoldingRow,
  type LinkedAccountRow,
  type SnapTradeAccount,
  type SnapTradeAccountData,
  type SnapTradeConnection,
} from '../../../src/ingest/adapters/snaptrade.js';
import { HttpError } from '../../_lib/errors.js';
import { handler, json, type RequestContext } from '../../_lib/handler.js';
import { dbError } from '../../_lib/dbError.js';
import { defaultLinkingDeps, linkingContext, type LinkingDeps } from '../../_lib/linking.js';
import { userClient } from '../../_lib/supabase.js';

/** §6.2: checked between accounts, well inside the function's 300 s limit and the 2-minute lease. */
export const SYNC_BUDGET_MS = 45_000;
/** §6: accounts fetched in parallel, at most this many at a time. */
export const SYNC_CONCURRENCY = 4;

export type SyncTrigger = 'manual' | 'auto_on_open';
export type SyncStatus = 'ok' | 'partial' | 'error';

export interface SyncRun {
  run_id: number;
  is_new: boolean;
  started_at: string;
  lease_expires_at: string;
}

/** A linked account as returned to the client. */
export type StoredAccount = LinkedAccountRow;
/** A holding as returned to the client (as stored: no price). */
export type StoredHolding = HoldingRow;

/** Database calls the sync makes as the caller (D18). Synced rows go through
 *  link.writer (the server, D7). */
export interface SyncDb {
  beginSync(trigger: SyncTrigger, portfolioId: string | null): Promise<SyncRun>;
  /** Account ID → last_synced_at, for the caller's stored accounts. */
  lastSynced(userId: string): Promise<Map<string, string | null>>;
  finishSync(runId: number, status: SyncStatus, accountsSynced: number, snaptradeCalls: number, errorCode: string | null): Promise<void>;
  /** The caller's own linked accounts and their holdings, as stored. */
  stored(userId: string): Promise<{ accounts: StoredAccount[]; holdings: StoredHolding[] }>;
}

export interface SyncDeps extends LinkingDeps {
  syncDb(accessToken: string): SyncDb;
  /** Milliseconds; injectable so tests can run the budget out. */
  now(): number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 1024;
const bad = () => new HttpError(400, 'invalid_request');

export async function parseSyncBody(request: Request): Promise<{ trigger: SyncTrigger; portfolioId: string | null }> {
  const text = await request.text();
  if (text.trim() === '') return { trigger: 'manual', portfolioId: null };
  if (text.length > MAX_BODY) throw bad();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw bad();
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw bad();
  const { trigger, portfolioId } = raw as Record<string, unknown>;
  if (trigger !== undefined && trigger !== 'manual' && trigger !== 'auto_on_open') throw bad();
  if (portfolioId !== undefined && portfolioId !== null && (typeof portfolioId !== 'string' || !UUID.test(portfolioId))) {
    throw bad();
  }
  return {
    trigger: (trigger as SyncTrigger | undefined) ?? 'manual',
    portfolioId: (portfolioId as string | null | undefined) ?? null,
  };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** Logins for connections that have no account in this run (no accounts at all,
 *  or every account skipped by the budget), so their status still updates. */
function connectionOnlyLogins(connections: SnapTradeConnection[], known: Set<string>): BrokerageLoginRow[] {
  const out: BrokerageLoginRow[] = [];
  for (const c of connections) {
    const id = str(c?.id);
    if (id === null || known.has(id)) continue;
    known.add(id);
    out.push({
      id,
      institution: str(c.brokerage?.display_name) ?? str(c.brokerage?.name) ?? 'Unknown',
      status: c.disabled === true ? 'needs_reauth' : 'ok',
    });
  }
  return out;
}

export interface SyncOutcome {
  status: SyncStatus;
  errorCode: string | null;
  accountsTotal: number;
  accountsSynced: number;
  /** Accounts not started because the time budget or rate limit was hit. */
  accountsDeferred: number;
  snaptradeCalls: number;
}

export function createSyncHandler(deps: SyncDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    const link = await linkingContext(request, ctx, deps);
    const { trigger, portfolioId } = await parseSyncBody(request);
    const db = deps.syncDb(link.accessToken);

    const run = await db.beginSync(trigger, portfolioId);
    if (!run.is_new) throw new HttpError(409, 'sync_in_progress');

    const started = deps.now();
    const listedAt = new Date(started).toISOString();
    let calls = 0;
    let outcome: SyncOutcome;
    try {
      const [connections, accounts, lastSynced] = await Promise.all([
        link.api.listConnections(),
        link.api.listAccounts(),
        db.lastSynced(link.userId),
      ]);
      calls += 2;
      const connById = new Map<string, SnapTradeConnection>();
      for (const c of connections) {
        const id = str(c?.id);
        if (id !== null) connById.set(id, c);
      }
      // Longest-waiting first (never synced before all), so accounts left out when
      // the budget runs out are not left out again.
      const age = (a: SnapTradeAccount) => Date.parse(lastSynced.get(a.id) ?? '') || 0;
      const queue = accounts
        .filter((a): a is SnapTradeAccount => str(a?.id) !== null)
        .sort((a, b) => age(a) - age(b));
      const loginOf = (a: SnapTradeAccount) => str(a.brokerage_authorization) ?? '';

      // Fetch, SYNC_CONCURRENCY accounts at a time; stop starting new ones when
      // the budget is spent.
      const fetched: SnapTradeAccountData[] = [];
      const failed = new Set<string>();
      let rateLimited = false;
      let next = 0;
      const worker = async () => {
        while (next < queue.length && !rateLimited && deps.now() - started < SYNC_BUDGET_MS) {
          const account = queue[next++];
          const [positions, balances] = await Promise.allSettled([
            link.api.positions(account.id),
            link.api.balances(account.id),
          ]);
          calls += 2;
          for (const r of [positions, balances]) {
            if (r.status !== 'rejected') continue;
            failed.add(account.id);
            if (r.reason instanceof HttpError && r.reason.code === 'snaptrade_rate_limited') rateLimited = true;
          }
          fetched.push({
            account,
            connection: connById.get(loginOf(account)) ?? null,
            positions: positions.status === 'fulfilled' ? positions.value : null,
            balances: balances.status === 'fulfilled' ? balances.value : null,
            fetchedAt: new Date(deps.now()).toISOString(),
          });
        }
      };
      await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, queue.length) }, worker));

      const normalized = normalizeSnapTrade(fetched);
      const loginIds = new Set(normalized.logins.map(l => l.id));
      const logins = [...normalized.logins, ...connectionOnlyLogins(connections, loginIds)];
      const stored = await link.writer.upsert(logins, normalized.accounts, listedAt);
      const written = new Set(stored.accountIds);
      // Connections the user removed: SnapTrade may still list them for a while. The
      // database skips them, and they don't count towards the result.
      const removing = new Set(stored.removing);
      const gone = new Set(queue.filter(a => removing.has(loginOf(a))).map(a => a.id));

      let synced = 0;
      let writeFailures = 0;
      for (const account of normalized.accounts) {
        if (account.last_synced_at === null || !written.has(account.id)) continue; // keep what's stored
        const rows = normalized.holdings.filter(h => h.linked_account_id === account.id);
        try {
          await link.writer.replaceHoldings(account.id, rows, account.last_synced_at);
          synced++;
        } catch (err) {
          // Forbidden: the user removed the connection since the upsert above.
          if (err instanceof HttpError && err.code === 'forbidden') gone.add(account.id);
          else writeFailures++;
        }
      }

      // Ask again for deletions SnapTrade hasn't finished after a day; the next sync
      // retries a failure.
      for (const id of stored.overdue) {
        calls++;
        await link.api.deleteConnection(id).catch(() => false);
      }

      const deferred = queue.slice(next).filter(a => !gone.has(a.id)).length;
      const total = queue.length - gone.size;
      const notSynced = total - synced;
      const status: SyncStatus = notSynced === 0 ? 'ok' : synced > 0 ? 'partial' : 'error';
      const errorCode =
        rateLimited ? 'snaptrade_rate_limited'
        : deferred > 0 ? 'time_budget'
        : writeFailures > 0 ? 'holdings_write_failed'
        : [...failed].some(id => !gone.has(id)) ? 'account_fetch_failed'
        : notSynced > 0 ? 'account_unreadable'
        : logins.some(l => l.status === 'needs_reauth' && stored.loginIds.includes(l.id)) ? 'needs_reauth'
        : stored.missing > 0 ? 'connection_missing'
        : removing.size > 0 ? 'removal_pending'
        : null;
      outcome = {
        status, errorCode, accountsTotal: total, accountsSynced: synced,
        accountsDeferred: deferred, snaptradeCalls: calls,
      };
    } catch (err) {
      // Record the failure, then answer with the original error. If even this
      // fails, the lease expires and the next sync isn't blocked.
      const code = err instanceof HttpError ? err.code : 'internal_error';
      try {
        await db.finishSync(run.run_id, 'error', 0, calls, code);
      } catch {
        // Best effort.
      }
      throw err;
    }

    await db.finishSync(run.run_id, outcome.status, outcome.accountsSynced, outcome.snaptradeCalls, outcome.errorCode);
    if (outcome.errorCode) ctx.setErrorCode(outcome.errorCode);
    const stored = await db.stored(link.userId);
    return json({
      run: {
        id: run.run_id,
        status: outcome.status,
        error_code: outcome.errorCode,
        accounts_total: outcome.accountsTotal,
        accounts_synced: outcome.accountsSynced,
        accounts_deferred: outcome.accountsDeferred,
      },
      accounts: stored.accounts,
      holdings: stored.holdings,
    });
  };
}

// ─── Supabase implementation (as the caller) ─────────────────────────────────

const ACCOUNT_COLUMNS = 'id, login_id, institution, name, account_type, mask, last_synced_at';
const HOLDING_COLUMNS =
  'linked_account_id, security_id, ticker, figi, kind, cusip, description, units, market_value, cost_basis, as_of';

/** Numeric columns arrive as strings or numbers; the client wants numbers. */
const num = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

export function supabaseSyncDb(client: SupabaseClient): SyncDb {
  return {
    async beginSync(trigger, portfolioId) {
      const { data, error } = await client.rpc('begin_sync', { p_trigger: trigger, p_portfolio_id: portfolioId });
      if (error) throw dbError(error);
      return data as SyncRun;
    },
    async lastSynced(userId) {
      const { data, error } = await client.from('linked_accounts').select('id, last_synced_at').eq('user_id', userId);
      if (error) throw dbError(error);
      return new Map(((data ?? []) as { id: string; last_synced_at: string | null }[]).map(a => [a.id, a.last_synced_at]));
    },
    async finishSync(runId, status, accountsSynced, snaptradeCalls, errorCode) {
      const { error } = await client.rpc('finish_sync', {
        p_run_id: runId, p_status: status, p_accounts_synced: accountsSynced,
        p_snaptrade_calls: snaptradeCalls, p_error_code: errorCode,
      });
      if (error) throw dbError(error);
    },
    async stored(userId) {
      const { data: accounts, error } = await client
        .from('linked_accounts')
        .select(ACCOUNT_COLUMNS)
        .eq('user_id', userId)
        .order('id');
      if (error) throw dbError(error);
      const ids = (accounts ?? []).map(a => (a as { id: string }).id);
      if (ids.length === 0) return { accounts: [], holdings: [] };
      const { data: holdings, error: hErr } = await client
        .from('holdings')
        .select(HOLDING_COLUMNS)
        .in('linked_account_id', ids)
        .order('linked_account_id')
        .order('security_id');
      if (hErr) throw dbError(hErr);
      return {
        accounts: (accounts ?? []) as StoredAccount[],
        holdings: ((holdings ?? []) as Record<string, unknown>[]).map(h => ({
          ...(h as unknown as StoredHolding),
          units: num(h.units),
          market_value: num(h.market_value) ?? 0,
          cost_basis: num(h.cost_basis),
        })),
      };
    },
  };
}

export const defaultSyncDeps: SyncDeps = {
  ...defaultLinkingDeps,
  syncDb: token => supabaseSyncDb(userClient(token)),
  now: () => Date.now(),
};

export const syncRoute = handler(
  { route: 'snaptrade.sync', methods: ['POST'] },
  createSyncHandler(defaultSyncDeps),
);

export default { fetch: syncRoute };
