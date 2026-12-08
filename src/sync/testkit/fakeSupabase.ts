// Test-only: an in-memory stand-in for the Supabase client, just big enough for
// src/sync/. It mirrors the real database contract the sync code relies on:
//   * save_portfolio's optimistic concurrency (supabase/migrations/…_rpcs.sql):
//     a stale seen revision returns {status:'conflict', portfolio:<row>} and
//     writes nothing; otherwise revision + 1, updated_by = caller;
//   * RLS: a caller sees rows only in households they belong to;
//   * Realtime postgres_changes UPDATE events, delivered only to members;
//   * network failure: a client that is `offline` gets PostgREST's fetch error
//     shape ({ code: '', message: 'TypeError: Failed to fetch' }).
// Synthetic data only. Never imported by app code.

import type { SupabaseClient } from '@supabase/supabase-js';

type Role = 'owner' | 'editor' | 'viewer';

interface MemberRow { household_id: string; user_id: string; role: Role; display_name: string; created_at: string }
interface PersonRow { id: string; household_id: string; name: string; user_id: string | null }
interface PortfolioRowRaw {
  id: string; household_id: string; name: string; state: unknown; schema_version: number;
  revision: number; created_by: string | null; updated_by: string | null; updated_at: string;
}

type Result = { data: unknown; error: unknown };
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const NETWORK_ERROR = { code: '', message: 'TypeError: Failed to fetch', details: '', hint: '' };
const pgError = (code: string, message: string) => ({ code, message, details: null, hint: null });

interface Subscription {
  userId: string;
  portfolioId: string;
  cb: (payload: { new: Partial<PortfolioRowRaw> }) => void;
  client: FakeClientHandle;
}

export interface FakeClientHandle {
  /** Simulate this device losing its connection. */
  offline: boolean;
  readonly userId: string;
  readonly client: SupabaseClient;
  /** Calls made through this client, by name (RPC name or `from:<table>`). */
  readonly calls: string[];
  /** Simulate a user with a verified authenticator app whose session is still
   *  at aal1 (the database returns nothing until the code is entered). */
  needsSecondFactor: boolean;
  /** Simulate a session signed out elsewhere or revoked: reads return no rows,
   *  RPCs fail with 42501 'not_authenticated', and a token refresh fails
   *  (supabase/migrations/20261207121000_require_live_session.sql). */
  sessionEnded: boolean;
}

export class FakeSupabase {
  members: MemberRow[] = [];
  people: PersonRow[] = [];
  portfolios = new Map<string, PortfolioRowRaw>();
  /** Every mapping saved through save_portfolio. */
  mappings: Record<string, unknown> = {};
  private subs = new Set<Subscription>();
  private seq = 0;
  private tick = Date.parse('2026-11-29T12:00:00Z');

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}0000000-0000-4000-8000-${String(this.seq).padStart(12, '0')}`;
  }

  private now(): string {
    this.tick += 60_000;
    return new Date(this.tick).toISOString();
  }

  /** A household with members (the sign-up trigger's personal household, or a shared one). */
  addHousehold(members: { userId: string; role: Role; name: string }[]): string {
    const householdId = this.id('b');
    for (const m of members) {
      this.members.push({ household_id: householdId, user_id: m.userId, role: m.role, display_name: m.name, created_at: this.now() });
      this.people.push({ id: this.id('d'), household_id: householdId, name: m.name, user_id: m.userId });
    }
    return householdId;
  }

  addPortfolio(householdId: string, state: unknown, by: string | null = null): string {
    const id = this.id('c');
    this.portfolios.set(id, {
      id, household_id: householdId, name: 'Ours', state: clone(state), schema_version: 1,
      revision: 0, created_by: by, updated_by: by, updated_at: this.now(),
    });
    return id;
  }

  /** Write a portfolio as if another client saved it (bumps revision, notifies Realtime). */
  serverSave(portfolioId: string, state: unknown, by: string): void {
    const row = this.portfolios.get(portfolioId)!;
    Object.assign(row, { state: clone(state), revision: row.revision + 1, updated_by: by, updated_at: this.now() });
    this.notify(row);
  }

  private role(userId: string, householdId: string): Role | null {
    return this.members.find(m => m.user_id === userId && m.household_id === householdId)?.role ?? null;
  }

  private visible(userId: string, householdId: string): boolean {
    return this.role(userId, householdId) !== null;
  }

  private notify(row: PortfolioRowRaw): void {
    for (const s of this.subs) {
      if (s.portfolioId !== row.id || !this.visible(s.userId, row.household_id) || s.client.offline) continue;
      const payload = { new: clone(row) };
      setTimeout(() => s.cb(payload), 0);
    }
  }

  /** A client acting as `userId` (one per device). */
  connect(userId: string): FakeClientHandle {
    const handle = { offline: false, needsSecondFactor: false, sessionEnded: false, userId, calls: [] as string[] } as FakeClientHandle & { client: SupabaseClient };
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the rpc/client closures below are built from plain functions and need the server instance
    const server = this;

    const rpc = async (fn: string, args: Record<string, unknown>): Promise<Result> => {
      handle.calls.push(fn);
      await Promise.resolve();
      if (handle.offline) return { data: null, error: NETWORK_ERROR };
      if (handle.sessionEnded) return { data: null, error: pgError('42501', 'not_authenticated') };
      return server.rpc(userId, fn, clone(args));
    };

    const from = (table: string) => {
      handle.calls.push(`from:${table}`);
      const filters: [string, unknown][] = [];
      let order: { col: string; asc: boolean } | null = null;
      let single = false;
      const exec = async (): Promise<Result> => {
        await Promise.resolve();
        if (handle.offline) return { data: null, error: NETWORK_ERROR };
        let rows: Record<string, unknown>[] = handle.sessionEnded ? [] : server.table(userId, table);
        for (const [c, v] of filters) rows = rows.filter(r => r[c] === v);
        if (order) {
          const { col, asc } = order;
          rows = [...rows].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (asc ? 1 : -1));
        }
        if (single) return { data: rows[0] ? clone(rows[0]) : null, error: null };
        return { data: clone(rows), error: null };
      };
      const builder = {
        select: () => builder,
        eq: (col: string, val: unknown) => { filters.push([col, val]); return builder; },
        order: (col: string, opts?: { ascending?: boolean }) => { order = { col, asc: opts?.ascending !== false }; return builder; },
        maybeSingle: () => { single = true; return builder; },
        then: <A, B>(ok: (r: Result) => A, bad?: (e: unknown) => B) => exec().then(ok, bad),
      };
      return builder;
    };

    const channel = () => {
      let sub: Subscription | null = null;
      const ch = {
        on: (_type: string, filter: { filter: string }, cb: Subscription['cb']) => {
          const portfolioId = filter.filter.replace(/^id=eq\./, '');
          sub = { userId, portfolioId, cb, client: handle };
          return ch;
        },
        subscribe: (status?: (s: string) => void) => {
          if (sub) server.subs.add(sub);
          if (status) setTimeout(() => status('SUBSCRIBED'), 0);
          return ch;
        },
        _sub: () => sub,
      };
      return ch;
    };

    const removeChannel = async (ch: { _sub: () => Subscription | null }) => {
      const s = ch._sub();
      if (s) server.subs.delete(s);
      return 'ok';
    };

    const auth = {
      // Auth refuses to refresh an ended session (supabase-js then drops it).
      refreshSession: async () => (handle.sessionEnded
        ? { data: { session: null, user: null }, error: { name: 'AuthApiError', status: 400, code: 'session_not_found' } }
        : { data: { session: { user: { id: userId } }, user: { id: userId } }, error: null }),
      mfa: {
        getAuthenticatorAssuranceLevel: async () => ({
          data: handle.needsSecondFactor
            ? { currentLevel: 'aal1', nextLevel: 'aal2' }
            : { currentLevel: 'aal1', nextLevel: 'aal1' },
          error: null,
        }),
      },
    };

    handle.client = { rpc, from, channel, removeChannel, auth } as unknown as SupabaseClient;
    return handle;
  }

  private table(userId: string, table: string): Record<string, unknown>[] {
    switch (table) {
      case 'household_members':
        return this.members.filter(m => this.visible(userId, m.household_id)) as unknown as Record<string, unknown>[];
      case 'household_people':
        return this.people.filter(p => this.visible(userId, p.household_id)) as unknown as Record<string, unknown>[];
      case 'portfolios':
        return [...this.portfolios.values()].filter(p => this.visible(userId, p.household_id)) as unknown as Record<string, unknown>[];
      default:
        throw new Error(`fake: no table ${table}`);
    }
  }

  private rpc(userId: string, fn: string, a: Record<string, unknown>): Result {
    const need = (householdId: string, min: Role): Result | null => {
      const rank = { viewer: 1, editor: 2, owner: 3 } as const;
      const r = this.role(userId, householdId);
      return r && rank[r] >= rank[min] ? null : { data: null, error: pgError('42501', 'forbidden') };
    };
    const stateOk = (s: unknown) =>
      !!s && typeof s === 'object' && typeof (s as { version?: unknown }).version === 'number';

    switch (fn) {
      case 'create_portfolio': {
        const denied = need(a.p_household_id as string, 'editor');
        if (denied) return denied;
        if (!stateOk(a.p_state)) return { data: null, error: pgError('22023', 'invalid_state') };
        const id = this.addPortfolio(a.p_household_id as string, a.p_state, userId);
        const row = this.portfolios.get(id)!;
        row.name = a.p_name as string;
        return { data: id, error: null };
      }
      case 'save_portfolio': {
        const row = this.portfolios.get(a.p_portfolio_id as string);
        if (!row) return { data: null, error: pgError('42501', 'forbidden') };
        const denied = need(row.household_id, 'editor');
        if (denied) return denied;
        if (!stateOk(a.p_state)) return { data: null, error: pgError('22023', 'invalid_state') };
        if (a.p_seen_revision !== row.revision) {
          const { id, household_id, name, state, schema_version, revision, updated_by, updated_at } = row;
          return {
            data: { status: 'conflict', portfolio: clone({ id, household_id, name, state, schema_version, revision, updated_by, updated_at }) },
            error: null,
          };
        }
        Object.assign(this.mappings, a.p_mappings);
        Object.assign(row, { state: a.p_state, revision: row.revision + 1, updated_by: userId, updated_at: this.now() });
        this.notify(row);
        return { data: { status: 'ok', revision: row.revision }, error: null };
      }
      case 'add_person': {
        const denied = need(a.p_household_id as string, 'editor');
        if (denied) return denied;
        const id = this.id('d');
        this.people.push({ id, household_id: a.p_household_id as string, name: a.p_name as string, user_id: null });
        return { data: id, error: null };
      }
      default:
        return { data: null, error: pgError('PGRST202', 'not_found') };
    }
  }

  /** The stored state of a portfolio (a copy). */
  stateOf(portfolioId: string): unknown {
    return clone(this.portfolios.get(portfolioId)?.state);
  }
}

/** Let queued promises and 0 ms timers run. */
export async function settle(rounds = 25): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise(r => setTimeout(r, 0));
}
