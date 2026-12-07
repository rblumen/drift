// The only place the secret key writes synced brokerage data (D7, D18, #286).
//
// Signed-in users can read these rows but not write them, so the server writes
// them. The key can do far more than that, so its use here is kept narrow:
//   * this file is the only linking code that may import supabaseAdmin
//     (api/_tests/guards.test.ts), and it calls exactly four functions, each of
//     which checks ownership in the database: the three brokerage writes, and
//     finish_sync, which ends the user's sync run (so a user can't end their own
//     lease through the Data API and start again at once);
//   * `userId` must come from the caller's verified token (linkingContext),
//     never from a request body.
// Reads, and everything else, act as the caller under RLS.

import type { BrokerageLoginRow, HoldingRow, LinkedAccountRow } from '../../src/ingest/adapters/snaptrade.js';
import { dbError } from './dbError.js';
import { supabaseAdmin } from './supabaseAdmin.js';

export interface UpsertResult {
  /** What was written. Connections being removed are skipped. */
  loginIds: string[];
  accountIds: string[];
  /** Stored logins SnapTrade no longer lists (now `error`). */
  missing: number;
  /** Removed logins SnapTrade still lists, and those to delete again. */
  removing: string[];
  overdue: string[];
}

export interface BrokerageWriter {
  /** Stores logins and accounts. `listedAt` says `logins` is every connection
   *  SnapTrade listed at that time, so removals can settle and vanished logins be
   *  flagged; null for an incomplete list. */
  upsert(logins: BrokerageLoginRow[], accounts: LinkedAccountRow[], listedAt: string | null): Promise<UpsertResult>;
  /** Replaces one account's holdings, its last_synced_at and whether they are
   *  complete, together. False when the data is older than what is stored: ignored. */
  replaceHoldings(accountId: string, rows: HoldingRow[], asOf: string, complete: boolean): Promise<boolean>;
  /** Removes a login; true when a row was deleted. */
  deleteLogin(loginId: string): Promise<boolean>;
  /** Ends one of the user's running sync runs. Counts and a fixed code only. */
  finishSync(runId: number, status: 'ok' | 'partial' | 'error', accountsSynced: number, snaptradeCalls: number, errorCode: string | null): Promise<void>;
}

type Rpc = (fn: string, args: Record<string, unknown>) =>
  PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;

/** A writer bound to one verified user. */
export function brokerageWriter(
  userId: string,
  rpc: Rpc = (fn, args) => supabaseAdmin().rpc(fn, args),
): BrokerageWriter {
  const call = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await rpc(fn, { p_user_id: userId, ...args });
    if (error) throw dbError(error);
    return data;
  };
  return {
    async upsert(logins, accounts, listedAt) {
      const data = await call('upsert_brokerage_data', {
        p_logins: logins.map(l => ({ id: l.id, institution: l.institution, status: l.status })),
        p_accounts: accounts.map(a => ({
          id: a.id, login_id: a.login_id, institution: a.institution,
          name: a.name, account_type: a.account_type, mask: a.mask,
        })),
        p_listed_at: listedAt,
      });
      const r = data as Record<string, unknown> | null;
      const ids = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);
      return {
        loginIds: ids(r?.login_ids),
        accountIds: ids(r?.account_ids),
        missing: Number(r?.missing ?? 0),
        removing: ids(r?.removing),
        overdue: ids(r?.overdue),
      };
    },
    async replaceHoldings(accountId, rows, asOf, complete) {
      const stored = await call('replace_holdings', {
        p_linked_account_id: accountId,
        p_rows: rows.map(h => ({
          security_id: h.security_id, ticker: h.ticker, figi: h.figi, kind: h.kind, cusip: h.cusip,
          description: h.description, units: h.units, market_value: h.market_value, cost_basis: h.cost_basis,
        })),
        p_as_of: asOf,
        p_complete: complete,
      });
      return stored !== null;
    },
    async deleteLogin(loginId) {
      return (await call('delete_brokerage_login', { p_login_id: loginId })) === true;
    },
    async finishSync(runId, status, accountsSynced, snaptradeCalls, errorCode) {
      await call('finish_sync', {
        p_run_id: runId, p_status: status, p_accounts_synced: accountsSynced,
        p_snaptrade_calls: snaptradeCalls, p_error_code: errorCode,
      });
    },
  };
}
