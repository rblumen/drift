// src/sync/linkedApi.ts — reads a portfolio's linked accounts and holdings (RLS),
// and calls the server's /api/v1/snaptrade routes (spec-account-linking §5.5, §6).
// Signed-in mode only. The client is passed in, never imported as a value.
//
// Errors are SyncApiError with a fixed code. Nothing here logs or stores holdings.

import type { SupabaseClient } from '@supabase/supabase-js';
import { syncTimes, type LinkedHolding } from '../ingest/compose';
import { SyncApiError, toSyncError } from './api';

/** A linked account assigned to the portfolio. */
export interface AssignedAccount {
  id: string;
  /** The Drift account it feeds; null until mapped. */
  accountId: string | null;
  institution: string;
  name: string | null;
  accountType: string | null;
  mask: string | null;
  /** SnapTrade's time for the stored holdings; null when never read. */
  lastSyncedAt: string | null;
  /** False: something in the account isn't supported and is left out. */
  holdingsComplete: boolean;
}

export interface LinkedData {
  accounts: AssignedAccount[];
  holdings: LinkedHolding[];
}

const PAGE = 1000;
const unexpected = () => new SyncApiError('unexpected_response', false);

type Page = PromiseLike<{ data: unknown; error: unknown }>;

/** Every row: the API returns at most 1,000 at a time, without saying so. */
async function allRows<T>(page: (from: number, to: number) => Page): Promise<T[]> {
  const out: T[] = [];
  for (;;) {
    let res: { data: unknown; error: unknown };
    try {
      res = await page(out.length, out.length + PAGE - 1);
    } catch (err) {
      throw toSyncError(err);
    }
    if (res.error) throw toSyncError(res.error);
    if (!Array.isArray(res.data)) throw unexpected();
    out.push(...(res.data as T[]));
    if (res.data.length < PAGE) return out;
  }
}

/** Numeric columns arrive as numbers or strings. A bad one fails the load: a
 *  holding counted as zero would look sold. */
function num(v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw unexpected();
  return n;
}
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));

interface RawAccount {
  id: string; institution: string; name: string | null; account_type: string | null;
  mask: string | null; last_synced_at: string | null; holdings_complete: boolean;
}
type RawHolding = Omit<LinkedHolding, 'account_id' | 'units' | 'market_value' | 'cost_basis'>
  & { units: unknown; market_value: unknown; cost_basis: unknown };

interface Assignment { linked_account_id: string; account_id: string | null }

async function readAccounts(client: SupabaseClient, portfolioId: string): Promise<{ assignments: Assignment[]; raw: RawAccount[] }> {
  const assignments = await allRows<Assignment>((from, to) =>
    client.from('account_assignments').select('linked_account_id, account_id')
      .eq('portfolio_id', portfolioId).order('linked_account_id').range(from, to));
  if (assignments.length === 0) return { assignments, raw: [] };
  const raw = await allRows<RawAccount>((from, to) =>
    client.from('linked_accounts')
      .select('id, institution, name, account_type, mask, last_synced_at, holdings_complete')
      .in('id', assignments.map(a => a.linked_account_id)).order('id').range(from, to));
  return { assignments, raw };
}

const MAX_READS = 3;

/** The portfolio's assigned accounts and their stored holdings, from one moment: if a
 *  sync or a mapping lands while reading, it reads again. */
export async function fetchLinkedData(client: SupabaseClient, portfolioId: string): Promise<LinkedData> {
  let before = await readAccounts(client, portfolioId);
  for (let i = 0; i < MAX_READS; i++) {
    const ids = before.assignments.map(a => a.linked_account_id);
    const holdings = ids.length === 0 ? [] : await allRows<RawHolding>((from, to) =>
      client.from('holdings')
        .select('linked_account_id, security_id, ticker, figi, kind, cusip, description, units, market_value, cost_basis, as_of')
        .in('linked_account_id', ids).order('linked_account_id').order('security_id').range(from, to));
    const after = await readAccounts(client, portfolioId);
    if (JSON.stringify(before) === JSON.stringify(after)) {
      // A session that lost access (MFA now required, or removed from the household)
      // reads no rows and no error, so "nothing linked" counts only if the portfolio
      // itself can still be read.
      if (!(await fetchPortfolioExists(client, portfolioId))) throw new SyncApiError('portfolio_unreadable', false);
      return toLinkedData(before.assignments, before.raw, holdings);
    }
    before = after;
  }
  throw new SyncApiError('changed_while_reading', true);
}

async function fetchPortfolioExists(client: SupabaseClient, portfolioId: string): Promise<boolean> {
  const rows = await allRows<{ id: string }>((from, to) =>
    client.from('portfolios').select('id').eq('id', portfolioId).range(from, to));
  return rows.length > 0;
}

function toLinkedData(assignments: Assignment[], raw: RawAccount[], holdings: RawHolding[]): LinkedData {
  const byId = new Map(raw.map(a => [a.id, a]));
  const mapped = new Map(assignments.map(a => [a.linked_account_id, a.account_id]));
  return {
    accounts: assignments.map(a => {
      const r = byId.get(a.linked_account_id);
      // Not readable: never continue without it.
      if (!r) throw new SyncApiError('linked_account_missing', true);
      return {
        id: r.id, accountId: a.account_id, institution: r.institution, name: r.name,
        accountType: r.account_type, mask: r.mask, lastSyncedAt: r.last_synced_at,
        holdingsComplete: r.holdings_complete,
      };
    }),
    holdings: holdings.map(h => ({
      ...h,
      account_id: mapped.get(h.linked_account_id) ?? null,
      units: numOrNull(h.units),
      market_value: num(h.market_value),
      cost_basis: numOrNull(h.cost_basis),
    })),
  };
}

/** Drift accounts fed by linked accounts. An account that has never been read isn't
 *  one yet, so it doesn't look emptied. */
export function linkedDriftAccountIds(data: LinkedData): string[] {
  return [...syncTimes(data.accounts).keys()];
}

// ─── /api/v1/snaptrade ───────────────────────────────────────────────────────

export interface Connection {
  id: string;
  institution: string;
  status: 'ok' | 'needs_reauth' | 'error';
  created_at: string;
  accounts: number;
  last_synced_at: string | null;
}

export interface SyncRunResult {
  id: number;
  status: 'ok' | 'partial' | 'error';
  error_code: string | null;
  accounts_total: number;
  accounts_synced: number;
  accounts_deferred: number;
  accounts_incomplete: number;
}

/** A sync's account, as stored, assigned or not. */
export interface SyncedAccount extends RawAccount { login_id: string }

export interface SyncResult {
  run: SyncRunResult;
  /** Null when the holdings were saved but couldn't be read back. */
  accounts: SyncedAccount[] | null;
}

const CODE = /^[a-z][a-z_]{0,63}$/;
/** The server stops writing at 80 s; leave room for the reply. */
export const API_TIMEOUT_MS = 120_000;

async function call(client: SupabaseClient, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  let token: string | undefined;
  try {
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    token = data.session?.access_token;
  } catch {
    throw new SyncApiError('session_unavailable', true);
  }
  if (!token) throw new SyncApiError('not_authenticated', false);

  let res: Response;
  let json: unknown = null;
  try {
    res = await fetch(`/api/v1/snaptrade/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch {
    throw new SyncApiError('network', true);
  }
  try {
    json = await res.json();
  } catch {
    // Not JSON (a proxy error page, or a cut-off reply): handled below.
  }
  if (!res.ok) {
    const error = (json as { error?: unknown } | null)?.error;
    throw new SyncApiError(
      typeof error === 'string' && CODE.test(error) ? error : `http_${res.status}`,
      res.status >= 500 || res.status === 429 || res.status === 409,
    );
  }
  if (typeof json !== 'object' || json === null) throw unexpected();
  return json as Record<string, unknown>;
}

/** A one-time SnapTrade portal link. Open it as a top-level navigation; never log it. */
export async function connectUrl(client: SupabaseClient, reconnect?: string): Promise<string> {
  const { url } = await call(client, 'POST', 'connect', reconnect === undefined ? {} : { reconnect });
  let parsed: URL;
  try {
    parsed = new URL(url as string);
  } catch {
    throw unexpected();
  }
  if (parsed.protocol !== 'https:') throw unexpected();
  return parsed.toString();
}

export async function listConnections(client: SupabaseClient): Promise<Connection[]> {
  const { connections } = await call(client, 'GET', 'connections');
  if (!Array.isArray(connections)) throw unexpected();
  return connections as Connection[];
}

export async function removeConnection(client: SupabaseClient, id: string): Promise<void> {
  await call(client, 'DELETE', `connections/${encodeURIComponent(id)}`);
}

export async function syncNow(
  client: SupabaseClient,
  trigger: 'manual' | 'auto_on_open' = 'manual',
  portfolioId?: string,
): Promise<SyncResult> {
  const reply = await call(client, 'POST', 'sync', { trigger, ...(portfolioId ? { portfolioId } : {}) });
  const run = reply.run as SyncRunResult | null | undefined;
  if (!run || typeof run.status !== 'string') throw unexpected();
  return { run, accounts: Array.isArray(reply.accounts) ? (reply.accounts as SyncedAccount[]) : null };
}

// ─── Accounts and assignments (as the user) ──────────────────────────────────

/** One of the user's own linked accounts, used in a portfolio or not. */
export interface OwnAccount {
  id: string;
  loginId: string;
  institution: string;
  name: string | null;
  accountType: string | null;
  mask: string | null;
  lastSyncedAt: string | null;
  holdingsComplete: boolean;
  /** The portfolio of this household it is used in. */
  portfolioId: string | null;
}

export async function fetchOwnAccounts(client: SupabaseClient, userId: string, householdId: string): Promise<OwnAccount[]> {
  const rows = await allRows<RawAccount & { login_id: string }>((from, to) =>
    client.from('linked_accounts')
      .select('id, login_id, institution, name, account_type, mask, last_synced_at, holdings_complete')
      .eq('user_id', userId).order('id').range(from, to));
  if (rows.length === 0) return [];
  const used = await allRows<{ linked_account_id: string; portfolio_id: string }>((from, to) =>
    client.from('account_assignments').select('linked_account_id, portfolio_id')
      .eq('household_id', householdId).order('linked_account_id').range(from, to));
  const portfolio = new Map(used.map(u => [u.linked_account_id, u.portfolio_id]));
  return rows.map(r => ({
    id: r.id, loginId: r.login_id, institution: r.institution, name: r.name, accountType: r.account_type,
    mask: r.mask, lastSyncedAt: r.last_synced_at, holdingsComplete: r.holdings_complete,
    portfolioId: portfolio.get(r.id) ?? null,
  }));
}

async function rpc(client: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<void> {
  let error: unknown;
  try {
    ({ error } = await client.rpc(fn, args));
  } catch (err) {
    throw toSyncError(err);
  }
  if (error) throw toSyncError(error);
}

/** Use one of the user's linked accounts in a portfolio. Owner: the user. */
export const assignAccount = (client: SupabaseClient, linkedAccountId: string, portfolioId: string) =>
  rpc(client, 'assign_account', { p_linked_account_id: linkedAccountId, p_portfolio_id: portfolioId });

export const unassignAccount = (client: SupabaseClient, linkedAccountId: string, householdId: string) =>
  rpc(client, 'unassign_account', { p_linked_account_id: linkedAccountId, p_household_id: householdId });
