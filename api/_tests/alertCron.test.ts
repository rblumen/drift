// The daily alert cron (spec-account-linking §5.13, §5.14, §9). Synthetic data
// only: an in-memory store stands in for the database, and SnapTrade is mocked.

import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_STRATEGY } from '../../src/engine/strategy.js';
import type { Episodes, SnapshotClasses } from '../../src/alerts/types.js';
import type { BrokerageLoginRow, HoldingRow, LinkedAccountRow, SnapTradeAccount } from '../../src/ingest/adapters/snaptrade.js';
import type { LinkedHolding } from '../../src/ingest/compose.js';
import type { AlertPatch, AlertRow, AlertStore, SnapshotRow } from '../_lib/alertStore.js';
import { parseClassOverrides, parseEpisodes } from '../_lib/alertStore.js';
import type { BrokerageWriter } from '../_lib/brokerageWriter.js';
import { isCronRequest } from '../_lib/cronAuth.js';
import { ALERT_EMAILS, sendAlertEmail, type AlertEmailKind } from '../_lib/email.js';
import { HttpError } from '../_lib/errors.js';
import { handler } from '../_lib/handler.js';
import type { SnapTradeApi } from '../_lib/snaptrade.js';
import { snapshotAfterSync } from '../_lib/snapshots.js';
import { createAlertCronHandler, FAILURE_EMAIL_EVERY_MS, type AlertCronDeps } from '../_lib/cron/alerts.js';

const OWNER = 'a0000000-0000-4000-8000-000000000001';
const SECRET = 'cron-secret-for-tests';
const DAY = 86_400_000;
/** Wednesday 2026-12-09, 5 pm US Eastern. */
const WED = Date.parse('2026-12-09T22:00:00Z');

// ─── Synthetic portfolios ────────────────────────────────────────────────────

const targets = Object.fromEntries(Object.keys(DEFAULT_STRATEGY.targets).map(k => [k, 0]));
const strategy = { ...DEFAULT_STRATEGY, targets: { ...targets, US_LARGE_CAP: 0.6, FIXED_INCOME: 0.4 } };

/** 60 / 40 target, one manual account. `stock` is the share actually in stock. */
function manualState(stock: number, extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    accounts: [{ id: 'roth', name: 'Synthetic Roth', institution: 'Test Brokerage', type: 'ROTH_IRA' }],
    positions: [
      { accountId: 'roth', ticker: 'VOO', marketValue: 123_400 * stock },
      { accountId: 'roth', ticker: 'BND', marketValue: 123_400 * (1 - stock) },
    ],
    strategy,
    tickerOverrides: {},
    ...extra,
  };
}

/** The same account, fed by a linked account instead of manual rows. */
function linkedState(extra: Record<string, unknown> = {}) {
  return { ...manualState(0.6, extra), positions: [] };
}

const holding = (ticker: string, value: number): LinkedHolding => ({
  linked_account_id: 'la1', security_id: `sec-${ticker}`, ticker, figi: null, kind: 'etf', cusip: null,
  description: `Synthetic ${ticker}`, units: 1, market_value: value, cost_basis: null,
  as_of: '2026-12-09T21:00:00Z', account_id: 'roth',
});

const out = (drift: number): SnapshotClasses => ({
  US_LARGE_CAP: { weight: 0.6 + drift, target: 0.6, tolerance: 0.05, drift, state: 'over' },
  FIXED_INCOME: { weight: 0.4 - drift, target: 0.4, tolerance: 0.05, drift: -drift, state: 'under' },
});

// ─── Fakes ───────────────────────────────────────────────────────────────────

class FakeStore implements AlertStore {
  portfolioRows: { id: string; state: unknown }[] = [];
  linkedBy = new Map<string, { accounts: { accountId: string | null; lastSyncedAt: string | null }[]; holdings: LinkedHolding[] }>();
  alertRows: AlertRow[] = [];
  snaps = new Map<string, Map<string, SnapshotRow>>();
  patches: (AlertPatch & { id: string })[] = [];
  runs: { id: number; status: string; errorCode?: string | null }[] = [];
  busy = false;
  email: string | null = 'owner@example.test';

  async beginCronSync() {
    if (this.busy) return { run_id: 99, is_new: false };
    this.runs.push({ id: this.runs.length + 1, status: 'running' });
    return { run_id: this.runs.length, is_new: true };
  }
  async lastSynced() { return new Map<string, { lastSyncedAt: string | null; loginId: string }>(); }
  async portfolios() { return this.portfolioRows; }
  async linked(portfolioId: string) { return this.linkedBy.get(portfolioId) ?? { accounts: [], holdings: [] }; }
  async alerts() { return this.alertRows.map(a => structuredClone(a)); }
  async snapshots(portfolioId: string, limit: number) {
    return [...(this.snaps.get(portfolioId) ?? new Map<string, SnapshotRow>()).values()]
      .sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, limit)
      .map(s => ({ date: s.date, classes: s.classes }));
  }
  async writeSnapshot(portfolioId: string, row: SnapshotRow) {
    if (!this.snaps.has(portfolioId)) this.snaps.set(portfolioId, new Map());
    this.snaps.get(portfolioId)!.set(row.date, row);
  }
  async saveAlert(id: string, patch: AlertPatch) {
    this.patches.push({ id, ...patch });
    const row = this.alertRows.find(a => a.id === id)!;
    if (patch.episodes !== undefined) row.episodes = patch.episodes;
    if (patch.lastFailureNotifiedAt !== undefined) row.lastFailureNotifiedAt = patch.lastFailureNotifiedAt;
  }
  async ownerEmail() { return this.email; }

  seed(portfolioId: string, date: string, classes: SnapshotClasses) {
    void this.writeSnapshot(portfolioId, { date, takenAt: `${date}T22:00:00Z`, classes, inBand: false, engineSha: 'seed', source: 'cron' });
  }
  alert(id: string, portfolioId: string, over: Partial<AlertRow> = {}) {
    this.alertRows.push({
      id, portfolioId, episodes: {}, lastFailureNotifiedAt: null,
      settings: { schedule: 'daily', day: null, rule: 'persistence', windowDays: 5, minDays: 3, classOverrides: null },
      ...over,
    });
  }
}

const account = (id: string): SnapTradeAccount => ({
  id, brokerage_authorization: 'login-1', name: `Account ${id}`, number: `0000${id}`,
  institution_name: 'Brokerage A', raw_type: 'investmentAccount',
});

function setup(opts: { api?: Partial<SnapTradeApi>; mode?: 'personal' | null; owner?: string | undefined; secret?: string | undefined; store?: FakeStore } = {}) {
  const store = opts.store ?? new FakeStore();
  const clock = { now: WED };
  const sent: { to: string; kind: AlertEmailKind }[] = [];
  const sendResult = { ok: true };
  const api: SnapTradeApi = {
    connectUrl: vi.fn(async () => 'https://portal.example.test/x'),
    listConnections: vi.fn(async () => [{ id: 'login-1', brokerage: { display_name: 'Brokerage A' } }]),
    listAccounts: vi.fn(async () => [account('la1')]),
    positions: vi.fn(async () => ({
      results: [
        { instrument: { kind: 'etf', id: 'sec-VOO', symbol: 'VOO', description: 'Synthetic VOO' }, units: '10', price: '8000' },
        { instrument: { kind: 'etf', id: 'sec-BND', symbol: 'BND', description: 'Synthetic BND' }, units: '10', price: '2000' },
      ],
      data_freshness: { as_of: '2026-12-09T21:00:00Z' },
    })),
    balances: vi.fn(async () => []),
    deleteConnection: vi.fn(async () => true),
    ...opts.api,
  };
  const finished: { runId: number; status: string; errorCode: string | null }[] = [];
  const writer: BrokerageWriter = {
    upsert: vi.fn(async (logins: BrokerageLoginRow[], accounts: LinkedAccountRow[]) => ({
      loginIds: logins.map(l => l.id), accountIds: accounts.map(a => a.id), missing: 0, removing: [], overdue: [],
    })),
    // A synced account's holdings become what the portfolio reads.
    replaceHoldings: vi.fn(async (accountId: string, rows: HoldingRow[], asOf: string) => {
      for (const linked of store.linkedBy.values()) {
        if (!linked.accounts.length) continue;
        linked.accounts = linked.accounts.map(a => ({ ...a, lastSyncedAt: asOf }));
        linked.holdings = rows.map(h => ({ ...h, linked_account_id: accountId, account_id: 'roth' }));
      }
      return true;
    }),
    deleteLogin: vi.fn(async () => true),
    finishSync: vi.fn(async (runId, status, _synced, _calls, errorCode) => { finished.push({ runId, status, errorCode }); }),
  };
  const deps: AlertCronDeps = {
    cronSecret: () => ('secret' in opts ? opts.secret : SECRET),
    mode: () => ('mode' in opts ? opts.mode! : null),
    personalOwner: () => ('owner' in opts ? opts.owner : OWNER),
    api: () => api,
    writer: () => writer,
    store: () => store,
    sendEmail: vi.fn(async (to, kind) => { if (sendResult.ok) sent.push({ to, kind }); return sendResult.ok; }),
    now: () => clock.now,
    sha: () => 'abc1234',
  };
  const lines: string[] = [];
  const route = handler({ route: 'cron.alerts', methods: ['GET', 'POST'], sink: l => lines.push(l) }, createAlertCronHandler(deps));
  const run = async (token: string | null = SECRET, method = 'GET') => {
    const res = await route(new Request('https://drift.example.test/api/v1/cron/alerts', {
      method, headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, log: lines[lines.length - 1] };
  };
  return { store, clock, sent, sendResult, api, writer, finished, run, deps };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('cron auth', () => {
  it('refuses a missing or wrong secret, and touches nothing', async () => {
    const { run, store, deps } = setup();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.6) }];
    for (const token of [null, 'wrong', 'Bearer']) {
      const res = await run(token);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'cron_unauthorized' });
    }
    expect(store.snaps.size).toBe(0);
    expect(deps.sendEmail).not.toHaveBeenCalled();
  });

  it('refuses everyone while CRON_SECRET is unset', async () => {
    const { run } = setup({ secret: undefined });
    expect((await run('')).status).toBe(401);
    expect((await run('undefined')).status).toBe(401);
    expect(isCronRequest('', undefined)).toBe(false);
    expect(isCronRequest('', '')).toBe(false);
  });

  it('accepts GET (Vercel Cron) and POST, and nothing else', async () => {
    const { run } = setup();
    expect((await run(SECRET, 'GET')).status).toBe(200);
    expect((await run(SECRET, 'POST')).status).toBe(200);
    expect((await run(SECRET, 'DELETE')).status).toBe(405);
  });
});

describe('when it runs', () => {
  it('skips weekends, by the US Eastern date', async () => {
    const { run, store, clock } = setup();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.6) }];
    clock.now = Date.parse('2026-12-12T22:00:00Z'); // Saturday
    expect((await run()).body).toEqual({ ok: true, skipped: 'weekend' });
    // 03:00 UTC on Saturday is still Friday evening in New York.
    clock.now = Date.parse('2026-12-12T03:00:00Z');
    expect((await run()).body).toMatchObject({ date: '2026-12-11', snapshots: 1 });
    // And 03:00 UTC on Monday is still Sunday there.
    clock.now = Date.parse('2026-12-14T03:00:00Z');
    expect((await run()).body).toEqual({ ok: true, skipped: 'weekend' });
  });

  it('skips US market holidays: a snapshot then would repeat the day before', async () => {
    const { run, store, clock } = setup();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.6) }];
    clock.now = Date.parse('2026-12-25T22:00:00Z'); // Christmas, a Friday
    expect((await run()).body).toEqual({ ok: true, skipped: 'market_holiday' });
    clock.now = Date.parse('2026-12-24T22:00:00Z'); // Christmas Eve: an early close, still a trading day
    expect((await run()).body).toMatchObject({ date: '2026-12-24', snapshots: 1 });
    expect(store.snaps.get('p1')!.has('2026-12-25')).toBe(false);
  });

  it('does nothing without a configured owner', async () => {
    const { run, deps } = setup({ owner: undefined });
    const store = vi.spyOn(deps, 'store');
    expect((await run()).body).toEqual({ ok: true, skipped: 'no_owner' });
    expect(store).not.toHaveBeenCalled();
  });
});

describe('snapshots', () => {
  it('writes one weights-only snapshot per portfolio per day', async () => {
    const { run, store } = setup();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.8) }, { id: 'p2', state: manualState(0.6) }];
    const res = await run();
    expect(res.body).toEqual({
      ok: true, date: '2026-12-09', sync: 'off', portfolios: 2, snapshots: 2, alerts: 0, emails: 0, errors: 0,
    });
    const p1 = store.snaps.get('p1')!.get('2026-12-09')!;
    expect(p1).toMatchObject({ inBand: false, engineSha: 'abc1234', takenAt: '2026-12-09T22:00:00.000Z' });
    expect(p1.classes.US_LARGE_CAP).toMatchObject({ target: 0.6, state: 'over' });
    expect(p1.classes.US_LARGE_CAP.weight).toBeCloseTo(0.8, 10);
    expect(p1.classes.FIXED_INCOME.state).toBe('under');
    expect(store.snaps.get('p2')!.get('2026-12-09')!.inBand).toBe(true);
    // No dollar values, tickers or names: nothing above 1, and none of the fixture's text.
    const stored = JSON.stringify([...store.snaps.get('p1')!.values()]);
    expect(stored).not.toMatch(/VOO|BND|Synthetic|roth|98720|123400/);
    for (const c of Object.values(p1.classes)) {
      for (const v of Object.values(c)) if (typeof v === 'number') expect(Math.abs(v)).toBeLessThanOrEqual(1);
    }
  });

  it('a second run the same day replaces the snapshot', async () => {
    const { run, store } = setup();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.8) }];
    await run();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.6) }];
    await run();
    expect(store.snaps.get('p1')!.size).toBe(1);
    expect(store.snaps.get('p1')!.get('2026-12-09')!.inBand).toBe(true);
  });

  it('skips an empty portfolio and carries on past one that cannot be read', async () => {
    const { run, store } = setup();
    store.portfolioRows = [
      { id: 'empty', state: { ...manualState(0.6), positions: [] } },
      { id: 'broken', state: { version: 1, accounts: 'VOO 123400' } },
      { id: 'good', state: manualState(0.6) },
    ];
    store.alert('a-empty', 'empty');
    const res = await run();
    expect(res.body).toMatchObject({ ok: false, portfolios: 3, snapshots: 1, errors: 1 });
    expect([...store.snaps.keys()]).toEqual(['good']);
    expect(store.patches).toEqual([{ id: 'a-empty', lastRunAt: '2026-12-09T22:00:00.000Z', lastResult: 'waiting' }]);
    expect(res.log).toContain('"error_code":"alerts_partial"');
    expect(res.log).not.toMatch(/VOO|123400/);
  });
});

describe('alerts', () => {
  it('a one-day spike stays quiet', async () => {
    const { run, store, sent } = setup();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.8) }];
    store.alert('a1', 'p1');
    const res = await run();
    expect(res.body).toMatchObject({ alerts: 1, emails: 0, errors: 0 });
    expect(sent).toEqual([]);
    expect(store.patches).toEqual([{ id: 'a1', lastRunAt: '2026-12-09T22:00:00.000Z', lastResult: 'waiting', episodes: {} }]);
  });

  it('persistent drift emails once per episode, with fixed text only', async () => {
    const { run, store, sent, clock, deps } = setup();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.8) }];
    store.alert('a1', 'p1');
    store.seed('p1', '2026-12-07', out(0.2));
    store.seed('p1', '2026-12-08', out(0.2));

    const first = await run();
    expect(first.body).toMatchObject({ ok: true, emails: 1 });
    expect(sent).toEqual([{ to: 'owner@example.test', kind: 'drift' }]);
    // The email function is given an address and a kind: nothing about the portfolio.
    expect(vi.mocked(deps.sendEmail).mock.calls).toEqual([['owner@example.test', 'drift']]);
    const saved = store.patches[0];
    expect(saved).toMatchObject({ lastResult: 'drift', lastNotifiedAt: '2026-12-09T22:00:00.000Z' });
    expect(saved.episodes).toEqual({
      'FIXED_INCOME:under': { since: '2026-12-09', emailed: true },
      'US_LARGE_CAP:over': { since: '2026-12-09', emailed: true },
    });

    // Still out the next two days: the episode is open, and no second email.
    for (const day of [1, 2]) {
      clock.now = WED + day * DAY;
      expect((await run()).body).toMatchObject({ emails: 0, alerts: 1 });
    }
    expect(sent).toHaveLength(1);
    expect(store.patches.at(-1)).not.toHaveProperty('lastNotifiedAt');
  });

  it('retries a failed send on the next run', async () => {
    const { run, store, sent, sendResult, clock } = setup();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.8) }];
    store.alert('a1', 'p1');
    store.seed('p1', '2026-12-07', out(0.2));
    store.seed('p1', '2026-12-08', out(0.2));

    sendResult.ok = false;
    const failed = await run();
    expect(failed.body).toMatchObject({ ok: false, emails: 0, errors: 1 });
    expect(Object.values(store.alertRows[0].episodes).every(e => !e.emailed)).toBe(true);

    sendResult.ok = true;
    clock.now = WED + DAY;
    expect((await run()).body).toMatchObject({ ok: true, emails: 1 });
    expect(sent).toHaveLength(1);
    expect(Object.values(store.alertRows[0].episodes).every(e => e.emailed)).toBe(true);
  });

  it('sends nothing when the owner has no email address', async () => {
    const { run, store, deps } = setup();
    store.email = null;
    store.portfolioRows = [{ id: 'p1', state: manualState(0.8) }];
    store.alert('a1', 'p1', { settings: { schedule: 'daily', day: null, rule: 'instant', windowDays: 1, minDays: 1 } });
    expect((await run()).body).toMatchObject({ emails: 0, errors: 1 });
    expect(deps.sendEmail).not.toHaveBeenCalled();
  });

  it('reads as many snapshots as the widest window, and ignores alerts for other portfolios', async () => {
    const { run, store } = setup();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.6) }];
    store.alert('a1', 'p1', {
      settings: {
        schedule: 'daily', day: null, rule: 'persistence', windowDays: 5, minDays: 3,
        classOverrides: { CRYPTO: { windowDays: 20, minDays: 10 } },
      },
    });
    store.alert('gone', 'not-the-owners');
    const read = vi.spyOn(store, 'snapshots');
    expect((await run()).body).toMatchObject({ alerts: 1, errors: 0 });
    expect(read).toHaveBeenCalledWith('p1', 20);
    expect(store.patches.map(p => p.id)).toEqual(['a1']);
  });
});

describe('sync', () => {
  function linkedPortfolio(store: FakeStore, state = linkedState()) {
    store.portfolioRows = [{ id: 'p1', state }];
    store.linkedBy.set('p1', {
      accounts: [{ accountId: 'roth', lastSyncedAt: '2026-12-08T21:00:00Z' }],
      holdings: [holding('VOO', 60_000), holding('BND', 40_000)],
    });
  }

  it('syncs as a cron run, then snapshots the synced holdings', async () => {
    const { run, store, api, finished } = setup({ mode: 'personal' });
    linkedPortfolio(store);
    const res = await run();
    expect(res.body).toMatchObject({ ok: true, sync: 'ok', snapshots: 1, errors: 0 });
    expect(api.positions).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([{ runId: 1, status: 'ok', errorCode: null }]);
    // Stored holdings were 60 / 40; the sync brought 80 / 20.
    const snap = store.snaps.get('p1')!.get('2026-12-09')!;
    expect(snap.classes.US_LARGE_CAP.weight).toBeCloseTo(0.8, 10);
    expect(snap.inBand).toBe(false);
  });

  it('does not sync when linking is off, or automatic syncs are turned off', async () => {
    const off = setup({ mode: null });
    linkedPortfolio(off.store);
    expect((await off.run()).body).toMatchObject({ sync: 'off', snapshots: 1 });
    expect(off.api.listAccounts).not.toHaveBeenCalled();

    const manual = setup({ mode: 'personal' });
    linkedPortfolio(manual.store, linkedState({ linking: { autoSync: false } }));
    expect((await manual.run()).body).toMatchObject({ sync: 'off', snapshots: 1 });
    expect(manual.api.listAccounts).not.toHaveBeenCalled();
    expect(manual.store.runs).toEqual([]);
  });

  it('uses the stored holdings when another sync holds the lease', async () => {
    const { run, store, api } = setup({ mode: 'personal' });
    linkedPortfolio(store);
    store.busy = true;
    expect((await run()).body).toMatchObject({ ok: true, sync: 'busy', snapshots: 1 });
    expect(api.listAccounts).not.toHaveBeenCalled();
    expect(store.snaps.get('p1')!.get('2026-12-09')!.inBand).toBe(true);
  });

  it('a failed sync records no day for linked portfolios, but manual ones still get theirs', async () => {
    const { run, store, finished } = setup({
      mode: 'personal',
      api: { listAccounts: vi.fn(async () => { throw new HttpError(502, 'snaptrade_unavailable'); }) },
    });
    linkedPortfolio(store);
    store.portfolioRows.push({ id: 'manual', state: manualState(0.6) });
    const res = await run();
    expect(res.body).toMatchObject({ ok: false, sync: 'error', portfolios: 2, snapshots: 1, errors: 0 });
    expect([...store.snaps.keys()]).toEqual(['manual']);
    expect(finished).toEqual([{ runId: 1, status: 'error', errorCode: 'snaptrade_unavailable' }]);
    expect(res.log).toContain('"error_code":"sync_failed"');
  });

  it('an account that could not be read counts as a failed day', async () => {
    const { run, store } = setup({
      mode: 'personal',
      api: { positions: vi.fn(async () => { throw new HttpError(502, 'snaptrade_unavailable'); }) },
    });
    linkedPortfolio(store);
    expect((await run()).body).toMatchObject({ ok: false, sync: 'error', snapshots: 0 });
    expect(store.snaps.size).toBe(0);
  });

  it('sends the failure email at most once a week per alert', async () => {
    const { run, store, sent, clock } = setup({
      mode: 'personal',
      api: { listAccounts: vi.fn(async () => { throw new HttpError(502, 'snaptrade_unavailable'); }) },
    });
    linkedPortfolio(store);
    store.alert('a1', 'p1', { episodes: { 'US_LARGE_CAP:over': { since: '2026-12-01', emailed: true } } });

    expect((await run()).body).toMatchObject({ emails: 1 });
    expect(sent).toEqual([{ to: 'owner@example.test', kind: 'failure' }]);
    expect(store.patches[0]).toEqual({
      id: 'a1', lastRunAt: '2026-12-09T22:00:00.000Z', lastResult: 'error',
      lastFailureNotifiedAt: '2026-12-09T22:00:00.000Z',
    });
    // The episodes are left as they were: a failed day counts neither way.
    expect(store.alertRows[0].episodes).toEqual({ 'US_LARGE_CAP:over': { since: '2026-12-01', emailed: true } });

    // Thursday, Friday and the next Monday and Tuesday: still failing, no more email.
    for (const day of [1, 2, 5, 6]) {
      clock.now = WED + day * DAY;
      expect((await run()).body).toMatchObject({ emails: 0 });
    }
    expect(sent).toHaveLength(1);
    // A week on: one more.
    clock.now = WED + FAILURE_EMAIL_EVERY_MS;
    expect((await run()).body).toMatchObject({ emails: 1 });
    expect(sent).toHaveLength(2);
  });
});

describe('emails', () => {
  it('are fixed text with no amounts, tickers or class names', () => {
    for (const { subject, text } of Object.values(ALERT_EMAILS)) {
      const all = `${subject}\n${text}`;
      expect(all).not.toMatch(/\$|%|\d/);
      expect(all).not.toMatch(/\b[A-Z]{3,5}\b/); // nothing shaped like a ticker or class ID
      expect(all).toContain('Open Drift');
    }
    expect(ALERT_EMAILS.drift.text).toContain('Your scheduled check found drift beyond your bands. Open Drift to review.');
    expect(ALERT_EMAILS.failure.text).toContain("Your scheduled check couldn't finish. Open Drift to see why.");
  });

  it('go through Resend with the fixed body, and report failure instead of throwing', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const ok: typeof fetch = async (url, init) => { calls.push({ url: String(url), init: init! }); return new Response('{}', { status: 200 }); };
    expect(await sendAlertEmail('owner@example.test', 'drift', ok, 're_test')).toBe(true);
    expect(calls[0].url).toBe('https://api.resend.com/emails');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer re_test');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      from: 'Drift <no-reply@mail.bayleaflabs.com>',
      to: ['owner@example.test'],
      subject: ALERT_EMAILS.drift.subject,
      text: ALERT_EMAILS.drift.text,
    });

    const refused: typeof fetch = async () => new Response('{}', { status: 422 });
    const broken: typeof fetch = async () => { throw new Error('network'); };
    expect(await sendAlertEmail('owner@example.test', 'failure', refused, 're_test')).toBe(false);
    expect(await sendAlertEmail('owner@example.test', 'failure', broken, 're_test')).toBe(false);
    // No key configured: nothing is sent.
    const never = vi.fn(ok);
    expect(await sendAlertEmail('owner@example.test', 'drift', never, undefined)).toBe(false);
    expect(never).not.toHaveBeenCalled();
  });
});

describe('stored alert columns', () => {
  it('reads class overrides in the stored spelling and drops what it cannot read', () => {
    expect(parseClassOverrides({
      CRYPTO: { rule: 'average', window_days: 20, min_days: 10 },
      BAD: 'x',
      ODD: { rule: 'sometimes', window_days: '7' },
    })).toEqual({ CRYPTO: { rule: 'average', windowDays: 20, minDays: 10 }, ODD: {} });
    expect(parseClassOverrides(null)).toBeNull();
    expect(parseClassOverrides([])).toBeNull();
  });

  it('reads episodes and drops entries that are not episodes', () => {
    const stored: Record<string, unknown> = {
      'US_LARGE_CAP:over': { since: '2026-12-01', emailed: true, closedOn: '2026-12-05' },
      'FIXED_INCOME:under': { since: '2026-12-02' },
      junk: { since: 'yesterday', emailed: true },
      other: 7,
    };
    const expected: Episodes = {
      'US_LARGE_CAP:over': { since: '2026-12-01', emailed: true, closedOn: '2026-12-05' },
      'FIXED_INCOME:under': { since: '2026-12-02', emailed: false },
    };
    expect(parseEpisodes(stored)).toEqual(expected);
    expect(parseEpisodes('x')).toEqual({});
  });
});

describe('snapshotAfterSync (a manual sync, §5.14)', () => {
  it("writes today's row for each portfolio, marked as from a sync; the cron's later row replaces it", async () => {
    const store = new FakeStore();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.7) }, { id: 'p2', state: { nonsense: true } }];
    expect(await snapshotAfterSync(store, WED - 6 * 3_600_000, 'abc1234')).toBe(1);
    const row = store.snaps.get('p1')!.get('2026-12-09')!;
    expect(row).toMatchObject({ source: 'sync', inBand: false, engineSha: 'abc1234' });
    expect(row.classes.US_LARGE_CAP.drift).toBeCloseTo(0.1);
    expect(JSON.stringify(row)).not.toMatch(/123400|86380|VOO|Synthetic/); // weights only
    expect(store.snaps.has('p2')).toBe(false);

    const { run } = setup({ store });
    await run();
    expect(store.snaps.get('p1')!.get('2026-12-09')!.source).toBe('cron');
    expect(store.snaps.get('p1')!.size).toBe(1);
  });

  it('writes nothing on a weekend', async () => {
    const store = new FakeStore();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.7) }];
    expect(await snapshotAfterSync(store, WED + 3 * DAY, 'abc1234')).toBe(0);
    expect(store.snaps.size).toBe(0);
  });

  it('writes nothing on a market holiday', async () => {
    const store = new FakeStore();
    store.portfolioRows = [{ id: 'p1', state: manualState(0.7) }];
    expect(await snapshotAfterSync(store, Date.parse('2026-12-25T18:00:00Z'), 'abc1234')).toBe(0);
    expect(store.snaps.size).toBe(0);
  });
});
