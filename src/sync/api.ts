// src/sync/api.ts — thin typed wrappers over the portfolio tables and RPCs
// (spec-account-linking §4.1–4.3, §5.3–5.4). Signed-in mode only.
//
// Every write goes through a security-definer RPC (D7); reads go through RLS.
// The client is passed in (from getSupabase()), never imported as a value, so
// guest mode loads no Supabase code (src/sync/guestBoundary.test.ts).
//
// Errors become SyncApiError carrying only a code (a Postgres SQLSTATE, a
// PostgREST code, or a Drift snake_case message like 'forbidden'). Nothing here
// logs, and no error carries portfolio data.

import type { SupabaseClient } from '@supabase/supabase-js';

export interface Membership {
  householdId: string;
  role: 'owner' | 'editor' | 'viewer';
  createdAt: string;
}

/** A row of public.portfolios. `state` is unvalidated JSON until the caller
 *  runs it through appStateSchema. */
export interface PortfolioRow {
  id: string;
  householdId: string;
  name: string;
  state: unknown;
  revision: number;
  updatedBy: string | null;
  updatedAt: string;
}

export type SaveResult =
  | { status: 'ok'; revision: number }
  | { status: 'conflict'; portfolio: PortfolioRow };

export class SyncApiError extends Error {
  /** Stable code only; never user data. */
  readonly code: string;
  /** True for failures worth retrying (offline, timeout, expired token, 5xx). */
  readonly transient: boolean;
  constructor(code: string, transient: boolean) {
    super(`sync_${transient ? 'transient' : 'failed'}: ${code}`);
    this.name = 'SyncApiError';
    this.code = code;
    this.transient = transient;
  }
}

// SQLSTATE classes that mean "this request will never succeed as sent":
// 42 (permission, e.g. 'forbidden'), 22 (bad input, e.g. 'invalid_state'),
// 23 (constraint), P0 (raised exception). PGRST1xx/2xx are request errors.
const PERMANENT_CODE = /^(42|22|23|P0|PGRST1|PGRST2)/;
const DRIFT_MESSAGE = /^[a-z][a-z_]{0,63}$/;

interface PgError { code?: string | null; message?: string | null; status?: number }

/** Map a supabase-js error (or a thrown fetch error) to a SyncApiError. */
export function toSyncError(err: unknown): SyncApiError {
  if (err instanceof SyncApiError) return err;
  // A thrown TypeError is how fetch reports "offline"; any other thrown value
  // without a code is a bug, which retrying won't fix.
  if (err === null || typeof err !== 'object' || !('code' in err)) {
    return err instanceof TypeError ? new SyncApiError('network', true) : new SyncApiError('client_error', false);
  }
  const e = err as PgError;
  const sqlState = typeof e.code === 'string' ? e.code : '';
  // Drift RPCs raise stable codes ('forbidden', 'invalid_state', ...); prefer
  // those. Anything else in `message` might be free text, so it is dropped.
  const message = typeof e.message === 'string' && DRIFT_MESSAGE.test(e.message) ? e.message : '';
  if (!sqlState) return new SyncApiError(message || 'network', true);
  return new SyncApiError(message || sqlState, !PERMANENT_CODE.test(sqlState));
}

function unwrap<T>(res: { data: T | null; error: unknown }): T {
  if (res.error) throw toSyncError(res.error);
  return res.data as T;
}

async function run<T>(op: () => PromiseLike<{ data: T | null; error: unknown }>): Promise<T> {
  let res: { data: T | null; error: unknown };
  try {
    res = await op();
  } catch (err) {
    throw toSyncError(err);
  }
  return unwrap(res);
}

interface RawPortfolio {
  id: string;
  household_id: string;
  name: string;
  state: unknown;
  revision: number | string;
  updated_by: string | null;
  updated_at: string;
}

const PORTFOLIO_COLUMNS = 'id, household_id, name, state, revision, updated_by, updated_at';

export function toPortfolioRow(raw: RawPortfolio): PortfolioRow {
  return {
    id: raw.id,
    householdId: raw.household_id,
    name: raw.name,
    state: raw.state,
    // bigint arrives as a number from PostgREST (or a string from jsonb_build_object in some drivers).
    revision: Number(raw.revision),
    updatedBy: raw.updated_by ?? null,
    updatedAt: raw.updated_at,
  };
}

/** The caller's households, oldest first (the personal one the sign-up trigger made comes first). */
export async function listMemberships(client: SupabaseClient, userId: string): Promise<Membership[]> {
  const rows = await run<{ household_id: string; role: Membership['role']; created_at: string }[]>(() =>
    client
      .from('household_members')
      .select('household_id, role, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: true }),
  );
  return (rows ?? []).map(r => ({ householdId: r.household_id, role: r.role, createdAt: r.created_at }));
}

/** A household's portfolios, most recently saved first. */
export async function listPortfolios(client: SupabaseClient, householdId: string): Promise<PortfolioRow[]> {
  const rows = await run<RawPortfolio[]>(() =>
    client
      .from('portfolios')
      .select(PORTFOLIO_COLUMNS)
      .eq('household_id', householdId)
      .order('updated_at', { ascending: false }),
  );
  return (rows ?? []).map(toPortfolioRow);
}

/** One portfolio, or null when it's gone or no longer visible. */
export async function fetchPortfolio(client: SupabaseClient, portfolioId: string): Promise<PortfolioRow | null> {
  const row = await run<RawPortfolio | null>(() =>
    client.from('portfolios').select(PORTFOLIO_COLUMNS).eq('id', portfolioId).maybeSingle(),
  );
  return row ? toPortfolioRow(row) : null;
}

/** Display names for the household: members' household display names, then
 *  owner labels linked to a user (household_people.user_id) for anyone else. */
export async function listHouseholdNames(client: SupabaseClient, householdId: string): Promise<Map<string, string>> {
  const [members, people] = await Promise.all([
    run<{ user_id: string; display_name: string }[]>(() =>
      client.from('household_members').select('user_id, display_name').eq('household_id', householdId),
    ),
    run<{ user_id: string | null; name: string }[]>(() =>
      client.from('household_people').select('user_id, name').eq('household_id', householdId),
    ),
  ]);
  const names = new Map<string, string>();
  for (const p of people ?? []) if (p.user_id) names.set(p.user_id, p.name);
  for (const m of members ?? []) names.set(m.user_id, m.display_name);
  return names;
}

/** The household's owner labels. */
export async function listPeople(
  client: SupabaseClient,
  householdId: string,
): Promise<{ id: string; name: string; userId: string | null }[]> {
  const rows = await run<{ id: string; name: string; user_id: string | null }[]>(() =>
    client.from('household_people').select('id, name, user_id').eq('household_id', householdId),
  );
  return (rows ?? []).map(r => ({ id: r.id, name: r.name, userId: r.user_id }));
}

export async function addPerson(client: SupabaseClient, householdId: string, name: string): Promise<string> {
  return run<string>(() => client.rpc('add_person', { p_household_id: householdId, p_name: name }));
}

export async function createPortfolio(
  client: SupabaseClient,
  householdId: string,
  name: string,
  state: unknown,
): Promise<string> {
  return run<string>(() =>
    client.rpc('create_portfolio', { p_household_id: householdId, p_name: name, p_state: state }),
  );
}

/** Optimistic-concurrency save. `conflict` means nothing was written and
 *  carries the current row (spec §5.4). */
export async function savePortfolio(
  client: SupabaseClient,
  portfolioId: string,
  seenRevision: number,
  state: unknown,
  mappings: Record<string, string | null> = {},
): Promise<SaveResult> {
  const raw = await run<{ status: string; revision?: number | string; portfolio?: RawPortfolio }>(() =>
    client.rpc('save_portfolio', {
      p_portfolio_id: portfolioId,
      p_seen_revision: seenRevision,
      p_state: state,
      p_mappings: mappings,
    }),
  );
  if (raw?.status === 'ok' && raw.revision != null) return { status: 'ok', revision: Number(raw.revision) };
  if (raw?.status === 'conflict' && raw.portfolio) return { status: 'conflict', portfolio: toPortfolioRow(raw.portfolio) };
  throw new SyncApiError('unexpected_response', false);
}

export async function renamePortfolio(client: SupabaseClient, portfolioId: string, name: string): Promise<void> {
  await run(() => client.rpc('rename_portfolio', { p_portfolio_id: portfolioId, p_name: name }));
}

export async function deletePortfolio(client: SupabaseClient, portfolioId: string): Promise<void> {
  await run(() => client.rpc('delete_portfolio', { p_portfolio_id: portfolioId }));
}

/** Follow one portfolio's row (Realtime postgres_changes; RLS decides who
 *  receives it). Calls `onRevision` with the new revision on every UPDATE and
 *  with null when the channel (re)connects, so the caller can catch up on
 *  anything it missed. Returns an unsubscribe function. */
export function subscribePortfolio(
  client: SupabaseClient,
  portfolioId: string,
  onRevision: (revision: number | null) => void,
): () => void {
  const channel = client
    .channel(`portfolio:${portfolioId}`)
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'portfolios', filter: `id=eq.${portfolioId}` },
      (payload: { new?: { revision?: number | string } }) => {
        const rev = payload.new?.revision;
        onRevision(rev == null ? null : Number(rev));
      },
    )
    .subscribe((status: string) => {
      if (status === 'SUBSCRIBED') onRevision(null);
    });
  return () => { void client.removeChannel(channel); };
}
