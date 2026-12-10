// POST /api/v1/snaptrade/sync with SnapTrade and the database mocked (#286, spec §6,
// §6.2, §9). The fake database models begin_sync's lease the way the migration
// does: a running run blocks a new one until its lease expires. Synthetic data only.

import { describe, expect, it, vi } from 'vitest';
import type {
  BrokerageLoginRow,
  HoldingRow,
  LinkedAccountRow,
  SnapTradeAccount,
  SnapTradeConnection,
} from '../../src/ingest/adapters/snaptrade.js';
import { dbError } from '../_lib/dbError.js';
import { HttpError } from '../_lib/errors.js';
import { handler } from '../_lib/handler.js';
import type { BrokerageWriter } from '../_lib/brokerageWriter.js';
import { LINKING_RATE_RULES, type LinkingDb } from '../_lib/linking.js';
import type { SnapTradeApi } from '../_lib/snaptrade.js';
import {
  createSyncHandler,
  parseSyncBody,
  SYNC_BUDGET_MS,
  SYNC_CONCURRENCY,
  supabaseSyncDb,
  type SyncDb,
  type SyncDeps,
  type SyncStatus,
  type SyncTrigger,
} from '../v1/snaptrade/sync.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const LEASE_MS = 2 * 60_000;
const T0 = Date.parse('2026-12-01T12:00:00Z');

interface SyncBody {
  error?: string;
  run: { id: number; status: string; error_code: string | null; accounts_total: number; accounts_synced: number; accounts_deferred: number; accounts_incomplete: number };
  accounts: unknown[] | null;
  holdings: unknown[] | null;
}

// ─── Fakes ───────────────────────────────────────────────────────────────────

interface Run { id: number; status: 'running' | SyncStatus; leaseExpires: number; accountsSynced?: number; calls?: number; errorCode?: string | null }

class FakeDb implements SyncDb, BrokerageWriter {
  runs: Run[] = [];
  logins = new Map<string, BrokerageLoginRow>();
  accounts = new Map<string, LinkedAccountRow>();
  holdings = new Map<string, HoldingRow[]>();
  removedLogins = new Set<string>();
  upserts = 0;
  failReplaceFor = new Set<string>();
  constructor(readonly clock: { now: number }) {}

  async beginSync(_t: SyncTrigger, _p: string | null) {
    const live = this.runs.find(r => r.status === 'running' && r.leaseExpires > this.clock.now);
    if (live) return { run_id: live.id, is_new: false, started_at: '', lease_expires_at: new Date(live.leaseExpires).toISOString() };
    const run: Run = { id: this.runs.length + 1, status: 'running', leaseExpires: this.clock.now + LEASE_MS };
    this.runs.push(run);
    return { run_id: run.id, is_new: true, started_at: new Date(this.clock.now).toISOString(), lease_expires_at: new Date(run.leaseExpires).toISOString() };
  }
  listedAt: string | null = null;
  overdue: string[] = [];
  deleted: string[] = [];
  async lastSynced() {
    return new Map([...this.accounts.values()].map(a => [a.id, { lastSyncedAt: a.last_synced_at, loginId: a.login_id }] as const));
  }
  async upsert(logins: BrokerageLoginRow[], accounts: LinkedAccountRow[], listedAt: string | null) {
    this.upserts++;
    this.listedAt = listedAt;
    const listed = new Set(logins.map(l => l.id));
    const missing = listedAt === null ? [] : [...this.logins.values()].filter(l => !listed.has(l.id));
    for (const l of missing) this.logins.set(l.id, { ...l, status: 'error' });
    const keptLogins = logins.filter(l => !this.removedLogins.has(l.id)).map(l => l.id);
    for (const l of logins) if (!this.removedLogins.has(l.id)) this.logins.set(l.id, l);
    const kept = accounts.filter(a => !this.removedLogins.has(a.login_id));
    for (const a of kept) {
      this.accounts.set(a.id, { ...a, last_synced_at: this.accounts.get(a.id)?.last_synced_at ?? null });
    }
    return {
      loginIds: keptLogins, accountIds: kept.map(a => a.id), missing: missing.length,
      removing: [...listed].filter(id => this.removedLogins.has(id)), overdue: this.overdue,
    };
  }
  async deleteLogin(id: string) { this.deleted.push(id); return true; }
  complete = new Map<string, boolean>();
  async replaceHoldings(accountId: string, rows: HoldingRow[], asOf: string, complete: boolean) {
    const prev = this.accounts.get(accountId)?.last_synced_at ?? null;
    if (prev !== null && Date.parse(asOf) < Date.parse(prev)) return false; // as the database does
    this.complete.set(accountId, complete);
    if (this.failReplaceFor.has(accountId)) throw new HttpError(503, 'db_unavailable');
    this.holdings.set(accountId, rows);
    this.accounts.get(accountId)!.last_synced_at = asOf;
    return true;
  }
  async finishSync(runId: number, status: SyncStatus, accountsSynced: number, calls: number, errorCode: string | null) {
    const run = this.runs.find(r => r.id === runId && r.status === 'running');
    if (!run) throw new HttpError(400, 'invalid_request');
    Object.assign(run, { status, accountsSynced, calls, errorCode });
  }
  async stored() {
    return {
      accounts: [...this.accounts.values()].map(a => ({ ...a, holdings_complete: this.complete.get(a.id) ?? true })),
      holdings: [...this.holdings.values()].flat(),
    };
  }
}

const account = (id: string, login = 'login-1'): SnapTradeAccount => ({
  id, brokerage_authorization: login, name: `Account ${id}`, number: `0000${id}`,
  institution_name: 'Brokerage A', raw_type: 'investmentAccount',
});

const positionsFor = (id: string) => ({
  results: [{
    instrument: { kind: 'etf', id: `sec-${id}`, symbol: 'TEST1', description: 'Test fund' },
    units: '10', price: '100', cost_basis: '900',
  }],
  data_freshness: { as_of: '2026-12-01T11:00:00Z' },
});

function setup(opts: {
  accounts?: SnapTradeAccount[];
  connections?: SnapTradeConnection[];
  api?: Partial<SnapTradeApi>;
  clock?: { now: number };
  snapshot?: () => Promise<unknown>;
  db?: FakeDb;
  limit?: SyncDeps['limit'];
} = {}) {
  const clock = opts.clock ?? { now: T0 };
  const db = opts.db ?? new FakeDb(clock);
  const accts = opts.accounts ?? [account('a1'), account('a2')];
  const api: SnapTradeApi = {
    connectUrl: vi.fn(async () => 'https://portal.example.test/x'),
    listConnections: vi.fn(async () => opts.connections ?? [{ id: 'login-1', brokerage: { display_name: 'Brokerage A' } }]),
    listAccounts: vi.fn(async () => accts),
    positions: vi.fn(async (id: string) => positionsFor(id)),
    balances: vi.fn(async () => [{ currency: { code: 'USD' }, cash: '50' }]),
    deleteConnection: vi.fn(async () => true),
    ...opts.api,
  };
  const linkingDb: LinkingDb = {
    ownLogins: vi.fn(async () => []),
    ownsLogin: vi.fn(async () => true),
    requireSession: vi.fn(async () => OWNER),
  };
  const deps: SyncDeps = {
    verifyToken: async token => {
      if (token !== 'good-token') throw new HttpError(401, 'auth_invalid');
      return { userId: OWNER };
    },
    mode: () => 'personal',
    personalOwner: () => OWNER,
    api: () => api,
    db: () => linkingDb,
    writer: () => db,
    syncDb: () => db,
    now: () => clock.now,
    snapshot: vi.fn(opts.snapshot ?? (async () => 1)),
    limit: vi.fn(opts.limit ?? (async () => {})),
  };
  const lines: string[] = [];
  const route = handler({ route: 'snaptrade.sync', methods: ['POST'], sink: l => lines.push(l) }, createSyncHandler(deps));
  const sync = async (body?: unknown, token = 'good-token') => {
    const res = await route(new Request('https://drift.example.test/api/v1/snaptrade/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: res.status, body: (await res.json()) as SyncBody, log: lines[lines.length - 1] };
  };
  return { api, db, clock, sync, lines, deps };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('POST /api/v1/snaptrade/sync', () => {
  it('fetches every account, stores logins, accounts and holdings, and finishes ok', async () => {
    const { sync, db, api } = setup();
    const res = await sync();
    expect(res.status).toBe(200);
    expect(res.body.run).toMatchObject({ id: 1, status: 'ok', error_code: null, accounts_total: 2, accounts_synced: 2, accounts_deferred: 0 });
    expect(db.runs[0]).toMatchObject({ status: 'ok', accountsSynced: 2, calls: 6, errorCode: null });
    expect([...db.logins.values()]).toEqual([{ id: 'login-1', institution: 'Brokerage A', status: 'ok' }]);
    expect(db.accounts.get('a1')).toMatchObject({ login_id: 'login-1', mask: '00a1', last_synced_at: '2026-12-01T11:00:00.000Z' });
    expect(db.holdings.get('a1')!.map(h => [h.security_id, h.market_value])).toEqual([['CASH:USD', 50], ['sec-a1', 1000]]);
    expect(res.body.accounts).toHaveLength(2);
    expect(res.body.holdings).toHaveLength(4);
    // Read-only calls only, two per account.
    expect(api.positions).toHaveBeenCalledTimes(2);
    expect(api.balances).toHaveBeenCalledTimes(2);
  });

  it('never logs holdings, tickers or account names', async () => {
    const { sync } = setup();
    const { log } = await sync();
    expect(log).not.toMatch(/TEST1|Account a1|1000|Test fund/);
  });

  it('an account whose positions fail keeps its stored holdings (partial)', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    db.holdings.set('a2', [{ linked_account_id: 'a2', security_id: 'old', ticker: 'OLD', figi: null, kind: 'etf', cusip: null, description: null, units: 1, market_value: 7, cost_basis: null, as_of: 'x' }]);
    const { sync } = setup({
      db, clock,
      api: { positions: vi.fn(async (id: string) => { if (id === 'a2') throw new HttpError(502, 'snaptrade_unavailable'); return positionsFor(id); }) },
    });
    const res = await sync();
    expect(res.body.run).toMatchObject({ status: 'partial', error_code: 'account_fetch_failed', accounts_synced: 1 });
    expect(db.holdings.get('a2')!.map(h => h.security_id)).toEqual(['old']);
    expect(db.accounts.get('a2')!.last_synced_at).toBeNull();
  });

  it('every account failing is an error run, but logins and accounts are still recorded', async () => {
    const { sync, db } = setup({ api: { balances: vi.fn(async () => { throw new HttpError(502, 'snaptrade_unavailable'); }) } });
    const res = await sync();
    expect(res.status).toBe(200);
    expect(res.body.run).toMatchObject({ status: 'error', accounts_synced: 0 });
    expect(db.holdings.size).toBe(0);
    expect(db.accounts.size).toBe(2);
  });

  it('a disabled connection is stored as needs_reauth, including one with no accounts', async () => {
    const { sync, db } = setup({
      accounts: [account('a1', 'login-1')],
      connections: [
        { id: 'login-1', disabled: true, brokerage: { display_name: 'Brokerage A' } },
        { id: 'login-2', disabled: true, brokerage: { name: 'Brokerage B' } },
        { id: 'login-3', brokerage: { display_name: 'Brokerage C' } },
      ],
    });
    const res = await sync();
    expect(db.logins.get('login-1')!.status).toBe('needs_reauth');
    expect(db.logins.get('login-2')).toEqual({ id: 'login-2', institution: 'Brokerage B', status: 'needs_reauth' });
    expect(db.logins.get('login-3')!.status).toBe('ok');
    expect(res.body.run.error_code).toBe('needs_reauth');
  });

  it(`fetches at most ${SYNC_CONCURRENCY} accounts at a time`, async () => {
    let inFlight = 0;
    let peak = 0;
    const slow = async (id: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight--;
      return positionsFor(id);
    };
    const accounts = Array.from({ length: 10 }, (_, i) => account(`a${i}`));
    const { sync } = setup({ accounts, api: { positions: vi.fn(slow) } });
    const res = await sync();
    expect(res.body.run.accounts_synced).toBe(10);
    expect(peak).toBe(SYNC_CONCURRENCY);
  });

  it('stops starting accounts when the 45 s budget runs out; the rest wait for the next run', async () => {
    const clock = { now: T0 };
    const accounts = Array.from({ length: 8 }, (_, i) => account(`a${i}`));
    let fetches = 0;
    const { sync, db } = setup({
      clock, accounts,
      api: {
        positions: vi.fn(async (id: string) => {
          // Each account takes 10 s of the budget.
          if (++fetches > 0) clock.now += 10_000;
          return positionsFor(id);
        }),
      },
    });
    const res = await sync();
    expect(res.body.run).toMatchObject({ status: 'partial', error_code: 'time_budget' });
    expect(res.body.run.accounts_synced + res.body.run.accounts_deferred).toBe(8);
    expect(res.body.run.accounts_deferred).toBeGreaterThan(0);
    expect(clock.now - T0).toBeLessThan(SYNC_BUDGET_MS + 4 * 10_000);
    expect(db.runs[0].status).toBe('partial');

    // The next run picks up the rest.
    clock.now += LEASE_MS;
    const again = await sync();
    expect(again.body.run).toMatchObject({ status: 'partial' });
    // Still too slow for all 8, but the accounts left out last time went first.
    expect([...db.accounts.values()].filter(a => a.last_synced_at !== null)).toHaveLength(8);
  });

  it('a killed sync blocks the next one only until its lease expires', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    // A run that started and never finished (the function was killed).
    await db.beginSync('manual', null);

    const { sync } = setup({ db, clock });
    expect(await sync()).toMatchObject({ status: 409, body: { error: 'sync_in_progress' } });

    clock.now += LEASE_MS - 1;
    expect((await sync()).status).toBe(409);

    clock.now += 2;
    const res = await sync();
    expect(res.status).toBe(200);
    expect(res.body.run).toMatchObject({ id: 2, status: 'ok' });
    expect(db.runs[0].status).toBe('running'); // the killed run is left as it was
  });

  it('a SnapTrade failure before any account finishes the run as error and answers with the fixed code', async () => {
    const { sync, db } = setup({ api: { listAccounts: vi.fn(async () => { throw new HttpError(502, 'snaptrade_auth_failed'); }) } });
    const res = await sync();
    expect(res).toMatchObject({ status: 502, body: { error: 'snaptrade_auth_failed' } });
    expect(db.runs[0]).toMatchObject({ status: 'error', errorCode: 'snaptrade_auth_failed' });
    expect(db.upserts).toBe(0);
    // Finished, so the next sync isn't blocked.
    expect((await setup({ db, clock: db.clock }).sync()).status).toBe(200);
  });

  it('a holdings write failure for one account leaves the others synced', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    await setup({ db, clock }).sync();
    db.failReplaceFor.add('a1');
    const { sync } = setup({ db, clock, api: { positions: vi.fn(async (id: string) => ({ ...positionsFor(id), data_freshness: { as_of: '2026-12-01T11:30:00Z' } })) } });
    const res = await sync();
    expect(res.body.run).toMatchObject({ status: 'partial', error_code: 'holdings_write_failed', accounts_synced: 1 });
    expect(db.holdings.get('a1')).toHaveLength(2);
    expect(db.accounts.get('a1')!.last_synced_at).toBe('2026-12-01T11:00:00.000Z'); // never claims holdings that weren't written
  });

  it('a connection the user removed stays removed, and the rest syncs ok', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    db.removedLogins.add('login-gone');
    const { sync } = setup({ db, clock, accounts: [account('a1'), account('a2', 'login-gone')], connections: [{ id: 'login-1' }, { id: 'login-gone' }] });
    const res = await sync();
    expect(res.body.run).toMatchObject({ status: 'ok', accounts_total: 1, accounts_synced: 1 });
    expect(db.accounts.has('a2') || db.holdings.has('a2') || db.logins.has('login-gone')).toBe(false);
  });

  it.each([
    ['SnapTrade cannot read the holdings', { holdings_unavailable: true }],
    ['the first sync has not finished', { initial_sync_completed: false }],
  ])('an empty reply when %s keeps what is stored', async (_n, holdings) => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    await setup({ db, clock, accounts: [account('a1')] }).sync();
    const { sync } = setup({
      db, clock, accounts: [{ ...account('a1'), sync_status: { holdings: { last_successful_sync: '2026-12-01T11:30:00Z', ...holdings } } }],
      api: { positions: vi.fn(async () => ({ results: [] })), balances: vi.fn(async () => []) },
    });
    const res = await sync();
    expect(res.body.run).toMatchObject({ status: 'error', error_code: 'account_unreadable' });
    expect(db.holdings.get('a1')).toHaveLength(2);
    expect(db.accounts.get('a1')!.last_synced_at).toBe('2026-12-01T11:00:00.000Z');
  });

  it('a connection SnapTrade no longer lists is marked error, and reported', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    await setup({ db, clock, accounts: [account('a1')] }).sync();
    const { sync } = setup({ db, clock, accounts: [account('b1', 'login-2')], connections: [{ id: 'login-2' }] });
    const res = await sync();
    expect(db.logins.get('login-1')!.status).toBe('error');
    expect(res.body.run).toMatchObject({ status: 'ok', error_code: 'connection_missing' });
    expect(db.holdings.get('a1')).toHaveLength(2);
    expect(db.listedAt).toBe(new Date(T0).toISOString());
  });

  it('a removed connection does not colour the result, but is reported as still being removed', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    db.removedLogins.add('login-gone');
    const { sync } = setup({
      db, clock, accounts: [account('a1'), account('a2', 'login-gone')],
      connections: [{ id: 'login-1' }, { id: 'login-gone', disabled: true }],
      api: { positions: vi.fn(async (id: string) => { if (id === 'a2') throw new HttpError(502, 'snaptrade_unavailable'); return positionsFor(id); }) },
    });
    expect((await sync()).body.run).toMatchObject({ status: 'ok', error_code: 'removal_pending', accounts_total: 1, accounts_synced: 1 });
  });

  it('asks SnapTrade again to delete an overdue removal; a failure does not fail the sync', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    db.removedLogins.add('login-gone');
    db.overdue = ['login-gone'];
    const deleteConnection = vi.fn(async () => { throw new HttpError(502, 'snaptrade_unavailable'); });
    const { sync } = setup({ db, clock, accounts: [account('a1')], connections: [{ id: 'login-1' }, { id: 'login-gone' }], api: { deleteConnection } });
    expect((await sync()).body.run).toMatchObject({ status: 'ok', error_code: 'removal_pending' });
    expect(deleteConnection).toHaveBeenCalledWith('login-gone');
  });

  it('a connection removed mid-sync is not a write failure', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    db.replaceHoldings = async id => { if (id === 'a2') throw dbError({ code: '42501', message: 'forbidden' }); return true; };
    const { sync } = setup({ db, clock });
    expect((await sync()).body.run).toMatchObject({ status: 'ok', error_code: null, accounts_total: 1, accounts_synced: 1 });
  });

  it('a database that refuses every write is an error, never ok', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    db.replaceHoldings = async () => { throw dbError({ code: '42501', message: 'permission denied for function replace_holdings' }); };
    expect((await setup({ db, clock }).sync()).body.run).toMatchObject({
      status: 'error', error_code: 'holdings_write_failed', accounts_total: 2, accounts_synced: 0,
    });
  });

  it('a run where every account is older than what is stored is partial, not an error', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    let asOf = '2026-12-01T11:00:00Z';
    const positions = vi.fn(async (id: string) => ({ ...positionsFor(id), data_freshness: { as_of: asOf } }));
    const { sync } = setup({ db, clock, api: { positions } });
    await sync();
    asOf = '2026-11-01T11:00:00Z';
    expect((await sync()).body.run).toMatchObject({ status: 'partial', error_code: 'stale_data', accounts_synced: 0 });
  });

  it('data older than what is stored is not counted as synced', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    let asOf = '2026-12-01T11:00:00Z';
    const positions = vi.fn(async (id: string) => ({ ...positionsFor(id), data_freshness: { as_of: id === 'a1' ? asOf : '2026-12-01T11:00:00Z' } }));
    const { sync } = setup({ db, clock, api: { positions } });
    expect((await sync()).body.run.status).toBe('ok');
    asOf = '2026-11-01T11:00:00Z';
    expect((await sync()).body.run).toMatchObject({ status: 'partial', error_code: 'stale_data', accounts_total: 2, accounts_synced: 1 });
    expect(db.accounts.get('a1')!.last_synced_at).toBe('2026-12-01T11:00:00.000Z');
  });

  it('stops at a rate limit and says so', async () => {
    const accounts = Array.from({ length: 12 }, (_, i) => account(`a${i}`));
    const positions = vi.fn(async (): Promise<never> => { throw new HttpError(503, 'snaptrade_rate_limited'); });
    const { sync } = setup({ accounts, api: { positions } });
    expect((await sync()).body.run).toMatchObject({ status: 'error', error_code: 'snaptrade_rate_limited' });
    expect(positions.mock.calls.length).toBeLessThanOrEqual(SYNC_CONCURRENCY);
  });

  it('one unreadable position keeps the whole account as it was, and the run says so', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    await setup({ db, clock, accounts: [account('a1')] }).sync();
    const before = db.holdings.get('a1');
    const bad = { results: [...positionsFor('a1').results, { instrument: { kind: 'etf', id: 'x', symbol: 'X' }, units: '5', price: null }], data_freshness: { as_of: '2026-12-01T11:30:00Z' } };
    const res = await setup({ db, clock, accounts: [account('a1')], api: { positions: vi.fn(async () => bad) } }).sync();
    expect(res.body.run).toMatchObject({ status: 'error', error_code: 'account_unreadable' });
    expect(db.holdings.get('a1')).toBe(before);
    expect(db.accounts.get('a1')!.last_synced_at).toBe('2026-12-01T11:00:00.000Z');
  });

  it('an account with something unsupported is stored but incomplete, and the run is never ok', async () => {
    const opt = { results: [...positionsFor('a1').results, { instrument: { kind: 'option', id: 'o' }, units: '1', price: '5' }], data_freshness: { as_of: '2026-12-01T11:00:00Z' } };
    const { sync, db } = setup({ api: { positions: vi.fn(async (id: string) => (id === 'a1' ? opt : positionsFor(id))) } });
    const res = await sync();
    expect(res.body.run).toMatchObject({ status: 'partial', error_code: 'positions_skipped', accounts_synced: 2, accounts_incomplete: 1 });
    expect(Object.fromEntries(db.complete)).toEqual({ a1: false, a2: true });
    expect(res.body.accounts).toContainEqual(expect.objectContaining({ id: 'a1', holdings_complete: false }));
  });

  it('paper and credit accounts are ignored, not failures', async () => {
    const { sync, db } = setup({ accounts: [account('a1'), { ...account('p'), is_paper: true }] });
    expect((await sync()).body.run).toMatchObject({ status: 'ok', accounts_total: 1 });
    expect(db.accounts.has('p')).toBe(false);
  });

  it('an account that drops off SnapTrade\'s list is reported, with its holdings kept', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    await setup({ db, clock }).sync();
    for (const accounts of [[account('a1')], []]) {
      const res = await setup({ db, clock, accounts }).sync();
      expect(res.body.run).toMatchObject({ status: 'partial', error_code: 'account_missing' });
    }
    expect(db.holdings.get('a2')).toHaveLength(2);
  });

  it('lists that disagree: nothing is marked ok, missing or settled', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    await setup({ db, clock, accounts: [account('a1')] }).sync();
    db.logins.set('login-1', { id: 'login-1', institution: 'Brokerage A', status: 'needs_reauth' });
    const { sync } = setup({ db, clock, accounts: [account('a1'), account('b1', 'login-2')], connections: [{ id: 'login-2' }] });
    expect((await sync()).body.run).toMatchObject({ status: 'partial', error_code: 'lists_disagree', accounts_synced: 1 });
    expect(db.logins.get('login-1')!.status).toBe('needs_reauth');
    expect(db.listedAt).toBeNull();
  });

  it('no timestamp from SnapTrade: the account is unread, never stamped with our own time', async () => {
    const { sync, db } = setup({ accounts: [account('a1')], api: { positions: vi.fn(async () => ({ results: [] })) } });
    expect((await sync()).body.run).toMatchObject({ status: 'error', error_code: 'account_unreadable' });
    expect(db.holdings.has('a1')).toBe(false);
  });

  it('stops writing well before its lease ends', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    const accounts = Array.from({ length: 8 }, (_, i) => account(`a${i}`));
    const write = db.replaceHoldings.bind(db);
    let last = 0;
    db.replaceHoldings = async (...args) => { last = clock.now; clock.now += 14_000; return write(...args); };
    const res = await setup({ db, clock, accounts }).sync();
    expect(last - T0).toBeLessThan(LEASE_MS - 25_000);
    expect(res.body.run).toMatchObject({ status: 'partial', error_code: 'time_budget' });
    expect(res.body.run.accounts_synced + res.body.run.accounts_deferred).toBe(8);
  });

  it('retries overdue deletions only after the run is finished, and only a few', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    db.overdue = ['x1', 'x2', 'x3', 'x4'];
    const deleteConnection = vi.fn(async () => { expect(db.runs[0].status).not.toBe('running'); return true; });
    await setup({ db, clock, api: { deleteConnection } }).sync();
    expect(deleteConnection).toHaveBeenCalledTimes(2);
  });

  it('a failed finish or read-back does not hide that holdings were saved', async () => {
    const clock = { now: T0 };
    const once = new FakeDb(clock);
    const finish = once.finishSync.bind(once);
    let tries = 0;
    once.finishSync = async (...args) => { if (++tries === 1) throw new HttpError(503, 'db_unavailable'); await finish(...args); };
    expect((await setup({ db: once, clock }).sync()).body.run).toMatchObject({ status: 'ok', error_code: null });

    const down = new FakeDb(clock);
    down.finishSync = async () => { throw new HttpError(503, 'db_unavailable'); };
    expect(await setup({ db: down, clock }).sync()).toMatchObject({ status: 200, body: { run: { status: 'ok', error_code: 'finish_failed' } } });

    const blind = new FakeDb(clock);
    blind.stored = async () => { throw new HttpError(503, 'db_unavailable'); };
    expect(await setup({ db: blind, clock }).sync()).toMatchObject({ status: 200, body: { run: { status: 'ok' }, accounts: null, holdings: null } });
  });

  it('429 sync_cooldown when the previous run started too recently, before any SnapTrade call', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    db.beginSync = async () => { throw dbError({ code: 'P0001', message: 'sync_cooldown' }); };
    const { sync, api } = setup({ db, clock });
    const res = await sync({ trigger: 'auto_on_open' });
    expect(res).toMatchObject({ status: 429, body: { error: 'sync_cooldown' } });
    expect(res.log).toContain('sync_cooldown');
    expect(api.listConnections).not.toHaveBeenCalled();
    expect(api.listAccounts).not.toHaveBeenCalled();
    expect(db.runs).toEqual([]);
  });

  it('finishes the run through the server writer, for the verified caller', async () => {
    const clock = { now: T0 };
    const db = new FakeDb(clock);
    const finish = vi.spyOn(db, 'finishSync');
    await setup({ db, clock }).sync();
    expect(finish).toHaveBeenCalledWith(1, 'ok', 2, 6, null);
  });

  it('is rate limited per verified user, before the run starts or SnapTrade is called', async () => {
    const ok = setup();
    await ok.sync();
    expect(ok.deps.limit).toHaveBeenCalledWith(OWNER, LINKING_RATE_RULES.sync);

    const { sync, api, db } = setup({ limit: async () => { throw new HttpError(429, 'rate_limited'); } });
    expect(await sync()).toMatchObject({ status: 429, body: { error: 'rate_limited' } });
    expect(db.runs).toEqual([]);
    expect(api.listConnections).not.toHaveBeenCalled();

    const forged = setup();
    expect((await forged.sync(undefined, 'forged')).status).toBe(401);
    expect(forged.deps.limit).not.toHaveBeenCalled();
  });

  it("a manual sync records the day's drift snapshot for the verified caller", async () => {
    const { sync, deps } = setup();
    expect((await sync()).body.run.status).toBe('ok');
    expect(deps.snapshot).toHaveBeenCalledTimes(1);
    expect(deps.snapshot).toHaveBeenCalledWith(OWNER, T0);
  });

  it('no snapshot for an automatic sync, a failed one, or one that left accounts unread', async () => {
    const auto = setup();
    await auto.sync({ trigger: 'auto_on_open' });
    expect(auto.deps.snapshot).not.toHaveBeenCalled();

    const failed = setup({ api: { balances: vi.fn(async () => { throw new HttpError(502, 'snaptrade_unavailable'); }) } });
    expect((await failed.sync()).body.run.status).toBe('error');
    expect(failed.deps.snapshot).not.toHaveBeenCalled();

    const partial = setup({
      api: { positions: vi.fn(async (id: string) => { if (id === 'a2') throw new HttpError(502, 'snaptrade_unavailable'); return positionsFor(id); }) },
    });
    expect((await partial.sync()).body.run.error_code).toBe('account_fetch_failed');
    expect(partial.deps.snapshot).not.toHaveBeenCalled();
  });

  it('a snapshot that fails does not change the sync answer', async () => {
    const { sync } = setup({ snapshot: async () => { throw new HttpError(503, 'db_unavailable'); } });
    const res = await sync();
    expect(res.status).toBe(200);
    expect(res.body.run).toMatchObject({ status: 'ok', error_code: null });
  });

  it('no accounts is a clean, empty sync', async () => {
    const { sync } = setup({ accounts: [], connections: [] });
    const res = await sync();
    expect(res.body).toMatchObject({ run: { status: 'ok', accounts_total: 0 }, accounts: [], holdings: [] });
  });

  it('is gated like every linking route', async () => {
    const { sync, db } = setup();
    expect((await sync(undefined, 'forged')).status).toBe(401);
    expect(db.runs).toEqual([]);
  });
});

describe('supabaseSyncDb.stored', () => {
  it('reads every row past the 1,000-row limit', async () => {
    const total = 2300;
    const client = {
      from: (table: string) => {
        const b = {
          select: () => b, eq: () => b, in: () => b, order: () => b,
          range: async (from: number, to: number) => ({
            data: table === 'linked_accounts'
              ? (from === 0 ? [{ id: 'a1' }] : [])
              : Array.from({ length: Math.max(0, Math.min(to + 1, total, from + 1000) - from) }, (_, i) => ({ linked_account_id: 'a1', security_id: `s${from + i}`, market_value: '1' })),
            error: null,
          }),
        };
        return b;
      },
    } as unknown as Parameters<typeof supabaseSyncDb>[0];
    const out = await supabaseSyncDb(client).stored(OWNER);
    expect(new Set(out.holdings.map(h => h.security_id)).size).toBe(total);
  });
});

describe('supabaseSyncDb.beginSync', () => {
  it('maps the cooldown to 429 sync_cooldown, with no database text', async () => {
    const rpc = vi.fn(async () => ({ data: null, error: { code: 'P0001', message: 'sync_cooldown' } }));
    const client = { rpc } as unknown as Parameters<typeof supabaseSyncDb>[0];
    await expect(supabaseSyncDb(client).beginSync('manual', null)).rejects.toMatchObject({ status: 429, code: 'sync_cooldown' });
    expect(rpc).toHaveBeenCalledWith('begin_sync', { p_trigger: 'manual', p_portfolio_id: null });
  });

  it('no longer offers finish_sync as the caller', () => {
    const db = supabaseSyncDb({} as Parameters<typeof supabaseSyncDb>[0]);
    expect('finishSync' in db).toBe(false);
  });
});

describe('parseSyncBody', () => {
  const req = (body?: string) => new Request('https://x.test/', { method: 'POST', body });

  it('defaults to a manual sync with no portfolio', async () => {
    expect(await parseSyncBody(req())).toEqual({ trigger: 'manual', portfolioId: null });
  });

  it('accepts auto_on_open and a portfolio id', async () => {
    const id = 'c0000000-0000-4000-8000-000000000001';
    expect(await parseSyncBody(req(JSON.stringify({ trigger: 'auto_on_open', portfolioId: id }))))
      .toEqual({ trigger: 'auto_on_open', portfolioId: id });
  });

  it.each([
    ['cron is not a client trigger', { trigger: 'cron' }],
    ['portfolio id not a uuid', { portfolioId: 'abc' }],
    ['array', []],
  ])('400: %s', async (_n, body) => {
    await expect(parseSyncBody(req(JSON.stringify(body)))).rejects.toMatchObject({ code: 'invalid_request' });
  });
});
