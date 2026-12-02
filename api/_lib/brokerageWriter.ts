// The only place the secret key writes synced brokerage data (D7, D18, #286).
//
// Signed-in users can read these rows but not write them, so the server writes
// them. The key can do far more than that, so its use here is kept narrow:
//   * this file is the only linking code that may import supabaseAdmin
//     (api/_tests/guards.test.ts), and it calls exactly three functions, each of
//     which checks ownership in the database;
//   * `userId` must come from the caller's verified token (linkingContext),
//     never from a request body.
// Reads, and everything else, act as the caller under RLS.

import type { BrokerageLoginRow, HoldingRow, LinkedAccountRow } from '../../src/ingest/adapters/snaptrade.js';
import { dbError } from './dbError.js';
import { supabaseAdmin } from './supabaseAdmin.js';

export interface BrokerageWriter {
  /** Stores logins and accounts; resolves with the account IDs written. Removed
   *  connections are skipped, so they may be missing from the result. */
  upsert(logins: BrokerageLoginRow[], accounts: LinkedAccountRow[]): Promise<string[]>;
  /** Replaces one account's holdings and its last_synced_at, together. */
  replaceHoldings(accountId: string, rows: HoldingRow[], asOf: string): Promise<void>;
  /** Removes a login for good; true when a row was deleted. */
  deleteLogin(loginId: string): Promise<boolean>;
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
    async upsert(logins, accounts) {
      const data = await call('upsert_brokerage_data', {
        p_logins: logins.map(l => ({ id: l.id, institution: l.institution, status: l.status })),
        p_accounts: accounts.map(a => ({
          id: a.id, login_id: a.login_id, institution: a.institution,
          name: a.name, account_type: a.account_type, mask: a.mask,
        })),
      });
      const ids = (data as { account_ids?: unknown } | null)?.account_ids;
      return Array.isArray(ids) ? (ids as string[]) : [];
    },
    async replaceHoldings(accountId, rows, asOf) {
      await call('replace_holdings', {
        p_linked_account_id: accountId,
        p_rows: rows.map(h => ({
          security_id: h.security_id, ticker: h.ticker, figi: h.figi, kind: h.kind, cusip: h.cusip,
          description: h.description, units: h.units, market_value: h.market_value, cost_basis: h.cost_basis,
        })),
        p_as_of: asOf,
      });
    },
    async deleteLogin(loginId) {
      return (await call('delete_brokerage_login', { p_login_id: loginId })) === true;
    },
  };
}
