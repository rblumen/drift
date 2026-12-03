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
//    its last_synced_at and whether they are complete. An account with anything
//    unreadable in it, or whose
//    positions or balances are missing keeps its stored holdings, so a partial
//    fetch never empties an account.
// 4. finish_sync with counts and a fixed error code: never amounts, tickers,
//    names or SnapTrade text (§4.2 sync_runs, §8).
// 5. Return the caller's linked accounts and holdings as now stored (null if only
//    the read-back failed: they are saved, refresh), plus the run, so the panel updates without a second request.
//
// A connection SnapTrade reports as disabled is stored as `needs_reauth`, and one it
// no longer lists as `error` (its holdings are kept). A connection the user removed
// is skipped until SnapTrade finishes deleting it (`removal_pending`).
// Something Drift doesn't support (options, crypto, shorts, margin debt, other
// currencies) is left out: the account is stored with holdings_complete = false and
// the run is `partial` (`positions_skipped`), never `ok`. An account that drops off
// SnapTrade's list keeps its holdings (`account_missing`), as does one whose data is
// older than what is stored (`stale_data`).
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
/** No holdings write starts later than this into the run. With the 15 s database
 *  timeout, every write is over inside its 120 s lease. */
export const WRITE_DEADLINE_MS = 80_000;
/** Overdue deletions retried per run, after it is finished. */
const MAX_DELETION_RETRIES = 2;

export type SyncTrigger = 'manual' | 'auto_on_open';
export type SyncStatus = 'ok' | 'partial' | 'error';

export interface SyncRun {
  run_id: number;
  is_new: boolean;
  started_at: string;
  lease_expires_at: string;
}

/** A linked account as returned to the client. */
export type StoredAccount = LinkedAccountRow & { holdings_complete: boolean };
/** A holding as returned to the client (as stored: no price). */
export type StoredHolding = HoldingRow;

/** Database calls the sync makes as the caller (D18). Synced rows go through
 *  link.writer (the server, D7). */
export interface SyncDb {
  beginSync(trigger: SyncTrigger, portfolioId: string | null): Promise<SyncRun>;
  /** The caller's stored accounts, by ID. */
  lastSynced(userId: string): Promise<Map<string, { lastSyncedAt: string | null; loginId: string }>>;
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

/** Logins come from the connection list alone, so one SnapTrade doesn't list is
 *  never marked ok because an account still mentions it. */
function connectionLogins(connections: SnapTradeConnection[]): BrokerageLoginRow[] {
  const known = new Set<string>();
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
  /** Accounts not fetched or not written because the time or rate limit was hit. */
  accountsDeferred: number;
  /** Accounts stored without something Drift doesn't support. */
  accountsIncomplete: number;
  overdue: string[];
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
      const age = (a: SnapTradeAccount) => Date.parse(lastSynced.get(a.id)?.lastSyncedAt ?? '') || 0;
      const loginOf = (a: SnapTradeAccount) => str(a.brokerage_authorization) ?? '';
      const listed = accounts.filter((a): a is SnapTradeAccount => str(a?.id) !== null);
      // The two lists are separate calls and can disagree. An account whose
      // connection isn't listed waits, and then neither list counts as complete.
      const queue = listed.filter(a => connById.has(loginOf(a))).sort((a, b) => age(a) - age(b));
      const unlisted = listed.length - queue.length;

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
            connection: connById.get(loginOf(account)),
            positions: positions.status === 'fulfilled' ? positions.value : null,
            balances: balances.status === 'fulfilled' ? balances.value : null,
            fetchedAt: new Date(deps.now()).toISOString(),
          });
        }
      };
      await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, queue.length) }, worker));

      const normalized = normalizeSnapTrade(fetched);
      const logins = connectionLogins(connections);
      const stored = await link.writer.upsert(logins, normalized.accounts, unlisted === 0 ? listedAt : null);
      const written = new Set(stored.accountIds);
      // Connections the user removed: SnapTrade may still list them for a while. The
      // database skips them, and they don't count towards the result.
      const removing = new Set(stored.removing);
      const gone = new Set(queue.filter(a => removing.has(loginOf(a))).map(a => a.id));
      for (const id of normalized.excluded) gone.add(id); // practice accounts, lines of credit
      const incomplete = new Set(normalized.incomplete);

      let synced = 0;
      let writeFailures = 0;
      let stale = 0;
      let unwritten = 0;
      let incompleteStored = 0;
      for (const account of normalized.accounts) {
        if (account.last_synced_at === null || !written.has(account.id)) continue; // keep what's stored
        if (deps.now() - started > WRITE_DEADLINE_MS) {
          unwritten++;
          continue;
        }
        const rows = normalized.holdings.filter(h => h.linked_account_id === account.id);
        try {
          if (!await link.writer.replaceHoldings(account.id, rows, account.last_synced_at, !incomplete.has(account.id))) {
            stale++; // older than what is stored: ignored
            continue;
          }
          synced++;
          if (incomplete.has(account.id)) incompleteStored++;
        } catch (err) {
          // Forbidden: the user removed the connection since the upsert above.
          if (err instanceof HttpError && err.code === 'forbidden') gone.add(account.id);
          else writeFailures++;
        }
      }

      // Stored accounts that dropped off SnapTrade's list while their connection is
      // still on it (closed, or no longer readable). Their holdings are kept.
      const listedIds = new Set(listed.map(a => a.id));
      const missing = [...lastSynced].filter(([id, a]) =>
        !listedIds.has(id) && connById.has(a.loginId) && !removing.has(a.loginId)).length;

      const deferred = queue.slice(next).filter(a => !gone.has(a.id)).length + unwritten;
      const total = queue.length - gone.size + unlisted;
      const notSynced = total - synced;
      const status: SyncStatus =
        notSynced === 0 && missing === 0 && incompleteStored === 0 ? 'ok'
        // Older data ignored is not a failure.
        : synced > 0 || notSynced === stale ? 'partial'
        : 'error';
      const errorCode =
        rateLimited ? 'snaptrade_rate_limited'
        : deferred > 0 ? 'time_budget'
        : writeFailures > 0 ? 'holdings_write_failed'
        : [...failed].some(id => !gone.has(id)) ? 'account_fetch_failed'
        : unlisted > 0 ? 'lists_disagree'
        : stale > 0 && notSynced === stale ? 'stale_data'
        : notSynced > 0 ? 'account_unreadable'
        : missing > 0 ? 'account_missing'
        : incompleteStored > 0 ? 'positions_skipped'
        : logins.some(l => l.status === 'needs_reauth' && stored.loginIds.includes(l.id)) ? 'needs_reauth'
        : stored.missing > 0 ? 'connection_missing'
        : removing.size > 0 ? 'removal_pending'
        : null;
      outcome = {
        status, errorCode, accountsTotal: total, accountsSynced: synced,
        accountsDeferred: deferred, accountsIncomplete: incompleteStored, snaptradeCalls: calls,
        overdue: stored.overdue,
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

    // The holdings are saved: from here, a failure must not look as if they weren't.
    const finish = () =>
      db.finishSync(run.run_id, outcome.status, outcome.accountsSynced, outcome.snaptradeCalls, outcome.errorCode);
    let errorCode = outcome.errorCode;
    await finish().catch(finish).catch(() => { errorCode ??= 'finish_failed'; });
    // Ask again for deletions SnapTrade hasn't finished after a day; the next sync
    // retries the rest.
    for (const id of outcome.overdue.slice(0, MAX_DELETION_RETRIES)) {
      await link.api.deleteConnection(id).catch(() => false);
    }
    if (errorCode) ctx.setErrorCode(errorCode);
    const stored = await db.stored(link.userId).catch(() => ({ accounts: null, holdings: null }));
    return json({
      run: {
        id: run.run_id,
        status: outcome.status,
        error_code: errorCode,
        accounts_total: outcome.accountsTotal,
        accounts_synced: outcome.accountsSynced,
        accounts_deferred: outcome.accountsDeferred,
        accounts_incomplete: outcome.accountsIncomplete,
      },
      accounts: stored.accounts,
      holdings: stored.holdings,
    });
  };
}

// ─── Supabase implementation (as the caller) ─────────────────────────────────

const ACCOUNT_COLUMNS = 'id, login_id, institution, name, account_type, mask, last_synced_at, holdings_complete';
const HOLDING_COLUMNS =
  'linked_account_id, security_id, ticker, figi, kind, cusip, description, units, market_value, cost_basis, as_of';

/** Numeric columns arrive as strings or numbers; the client wants numbers. */
const num = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

const PAGE = 1000;

/** Every row: the API returns at most 1,000 at a time, without saying so. */
async function allRows(
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (;;) {
    const { data, error } = await page(out.length, out.length + PAGE - 1);
    if (error) throw dbError(error);
    const rows = (data ?? []) as Record<string, unknown>[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

export function supabaseSyncDb(client: SupabaseClient): SyncDb {
  return {
    async beginSync(trigger, portfolioId) {
      const { data, error } = await client.rpc('begin_sync', { p_trigger: trigger, p_portfolio_id: portfolioId });
      if (error) throw dbError(error);
      return data as SyncRun;
    },
    async lastSynced(userId) {
      const { data, error } = await client.from('linked_accounts').select('id, login_id, last_synced_at').eq('user_id', userId);
      if (error) throw dbError(error);
      return new Map(((data ?? []) as { id: string; login_id: string; last_synced_at: string | null }[])
        .map(a => [a.id, { lastSyncedAt: a.last_synced_at, loginId: a.login_id }]));
    },
    async finishSync(runId, status, accountsSynced, snaptradeCalls, errorCode) {
      const { error } = await client.rpc('finish_sync', {
        p_run_id: runId, p_status: status, p_accounts_synced: accountsSynced,
        p_snaptrade_calls: snaptradeCalls, p_error_code: errorCode,
      });
      if (error) throw dbError(error);
    },
    async stored(userId) {
      const accounts = await allRows((from, to) => client
        .from('linked_accounts').select(ACCOUNT_COLUMNS).eq('user_id', userId)
        .order('id').range(from, to));
      const ids = accounts.map(a => a.id as string);
      if (ids.length === 0) return { accounts: [], holdings: [] };
      const holdings = await allRows((from, to) => client
        .from('holdings').select(HOLDING_COLUMNS).in('linked_account_id', ids)
        .order('linked_account_id').order('security_id').range(from, to));
      return {
        accounts: accounts as unknown as StoredAccount[],
        holdings: holdings.map(h => ({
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
