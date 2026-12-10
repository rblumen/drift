import { describe, it, expect } from 'vitest';
import {
  composePositions as compose, combineSameTicker, exportState, editPositions, moveLocks, removableIds, replacedRows, linkedHoldingKey, linkedOverrideKey, syncTimes, sameRows, editedAccounts,
  type LinkedHolding, type SyncTimes,
} from './compose';
import { normalizeSnapTrade, type SnapTradeAccountData } from './adapters/snaptrade';
import fixture from './adapters/fixtures/snaptrade-synthetic.json';
import { accountFreshness } from './freshness';
import type { Account, Position } from '../engine/types';
import type { AppState } from './schema';

const ACCOUNTS: Account[] = [
  { id: 'brokerage', name: 'Joint Brokerage', institution: 'Brokerage A', type: 'TAXABLE' },
  { id: 'roth',      name: 'Alex Roth',       institution: 'Brokerage A', type: 'ROTH_IRA' },
  { id: '401k',      name: 'Sam 401(k)',      institution: 'Recordkeeper B', type: 'FOUR_OH_ONE_K' },
];

const MANUAL: Position[] = [
  { accountId: 'brokerage', ticker: 'VTI', marketValue: 1000 },
  { accountId: 'roth',      ticker: 'VXUS', marketValue: 999 },  // replaced by linked holdings
  { accountId: 'brokerage', ticker: 'BND', marketValue: 500, locked: true },
];

type ComposeState = Pick<AppState, 'accounts' | 'positions' | 'linkedPositionOverrides'>;
function state(overrides: Partial<ComposeState> = {}): ComposeState {
  return { accounts: ACCOUNTS, positions: MANUAL, linkedPositionOverrides: {}, ...overrides };
}

function holding(partial: Partial<LinkedHolding> & Pick<LinkedHolding, 'security_id'>): LinkedHolding {
  return {
    linked_account_id: 'la-1', account_id: 'roth', ticker: null, figi: null, kind: 'etf',
    cusip: null, description: null, units: 1, market_value: 100, cost_basis: null,
    as_of: '2026-11-20T12:00:00Z', ...partial,
  };
}

/** Every account with holdings is linked, synced when its holdings were. */
const dropReplacedRows = (s: ComposeState, times: SyncTimes, ids: ReadonlySet<string>) => {
  const gone = replacedRows(s, times, ids);
  return gone.length === 0 ? null : {
    positions: s.positions.filter(p => !gone.includes(p)),
    linkedPositionOverrides: moveLocks(s.linkedPositionOverrides, gone),
  };
};
const composePositions = (
  s: ComposeState, linked: LinkedHolding[],
  times: SyncTimes = syncTimes(linked.map(h => ({ accountId: h.account_id, lastSyncedAt: h.as_of }))),
) => compose(s, linked, times);

describe('composePositions', () => {
  it('returns AppState.positions unchanged when nothing is linked (guest mode)', () => {
    const out = composePositions(state(), []);
    expect(out).toEqual(MANUAL);
    out.forEach((p, i) => expect(p).toBe(MANUAL[i]));
  });

  it('takes a linked account’s positions only from holdings, ignoring its manual rows', () => {
    const out = composePositions(state(), [
      holding({ security_id: 's-vti', ticker: 'VTI', market_value: 2000, cost_basis: 1500, description: 'Total Market' }),
    ]);
    expect(out).toEqual([
      MANUAL[0], MANUAL[2],
      {
        accountId: 'roth', ticker: 'VTI', marketValue: 2000, costBasis: 1500,
        description: 'Total Market', lastUpdatedAt: Date.parse('2026-11-20T12:00:00Z'),
      },
    ]);
  });

  it('sets lastUpdatedAt from as_of so freshness shows the sync time', () => {
    const out = composePositions(state(), [holding({ security_id: 's1', ticker: 'VTI', as_of: '2026-11-18T08:00:00Z' })]);
    expect(accountFreshness(out, 'roth')).toBe(Date.parse('2026-11-18T08:00:00Z'));
  });

  it('keys a ticker-less holding as SEC:<security_id>', () => {
    const out = composePositions(state(), [holding({ security_id: 'sec-cit-2050', ticker: null })]);
    expect(out[out.length - 1]?.ticker).toBe('SEC:sec-cit-2050');
    expect(linkedHoldingKey({ ticker: '  ', security_id: 'x' })).toBe('SEC:x');
  });

  it('applies linkedPositionOverrides.locked by account + key', () => {
    const out = composePositions(
      state({
        linkedPositionOverrides: {
          [linkedOverrideKey('roth', 'VTI')]: { locked: true },
          [linkedOverrideKey('roth', 'SEC:s2')]: { locked: true },
          [linkedOverrideKey('roth', 'BND')]: { locked: false },
          [linkedOverrideKey('brokerage', 'VTI')]: { locked: true }, // manual account: not applied
        },
      }),
      [
        holding({ security_id: 's1', ticker: 'VTI' }),
        holding({ security_id: 's2', ticker: null }),
        holding({ security_id: 's3', ticker: 'BND' }),
      ],
    );
    const roth = out.filter(p => p.accountId === 'roth');
    expect(roth.map(p => [p.ticker, p.locked])).toEqual([
      ['VTI', true], ['SEC:s2', true], ['BND', undefined],
    ]);
    expect(out.find(p => p.accountId === 'brokerage' && p.ticker === 'VTI')?.locked).toBeUndefined();
  });

  it('combines several linked accounts mapped to one account instead of dropping any (#234)', () => {
    const out = composePositions(state(), [
      holding({ linked_account_id: 'la-1', security_id: 's-vti', ticker: 'VTI', market_value: 100, cost_basis: 80, as_of: '2026-11-20T00:00:00Z' }),
      holding({ linked_account_id: 'la-2', security_id: 's-vti', ticker: 'VTI', market_value: 50, cost_basis: 40, as_of: '2026-11-19T00:00:00Z' }),
      holding({ linked_account_id: 'la-2', security_id: 's-bnd', ticker: 'BND', market_value: 30 }),
      holding({ linked_account_id: 'la-1', security_id: 'CASH:USD', ticker: 'CASH:USD', kind: 'cash', market_value: 5 }),
      holding({ linked_account_id: 'la-2', security_id: 'CASH:USD', ticker: 'CASH:USD', kind: 'cash', market_value: 7 }),
    ]);
    const roth = out.filter(p => p.accountId === 'roth');
    expect(roth).toEqual([
      // Same ticker summed; the older sync time wins so staleness isn't hidden.
      { accountId: 'roth', ticker: 'VTI', marketValue: 150, costBasis: 120, lastUpdatedAt: Date.parse('2026-11-19T00:00:00Z') },
      { accountId: 'roth', ticker: 'BND', marketValue: 30, lastUpdatedAt: Date.parse('2026-11-20T12:00:00Z') },
      { accountId: 'roth', ticker: 'CASH:USD', marketValue: 12, lastUpdatedAt: Date.parse('2026-11-20T12:00:00Z') },
    ]);
    const total = roth.reduce((s, p) => s + p.marketValue, 0);
    expect(total).toBe(192);
  });

  it('drops an aggregate cost basis when any combined part lacks one', () => {
    const out = composePositions(state(), [
      holding({ linked_account_id: 'la-1', security_id: 's1', ticker: 'VTI', cost_basis: 80 }),
      holding({ linked_account_id: 'la-2', security_id: 's1', ticker: 'VTI', cost_basis: null }),
    ]);
    expect(out[out.length - 1]).not.toHaveProperty('costBasis');
  });

  it('ignores unmapped holdings and holdings for accounts not in the portfolio', () => {
    const out = composePositions(state(), [
      holding({ security_id: 's1', ticker: 'VTI', account_id: null }),
      holding({ security_id: 's2', ticker: 'VTI', account_id: 'deleted-account' }),
    ]);
    expect(out).toEqual(MANUAL);
  });

  it('empties a linked account that currently has no holdings', () => {
    const out = composePositions(state(), [], new Map([['roth', 1], ['not-in-portfolio', 1]]));
    expect(out).toEqual([MANUAL[0], MANUAL[2]]);
  });

  it('orders linked positions by the portfolio’s account order', () => {
    const out = composePositions(state(), [
      holding({ security_id: 'a', ticker: 'BND', account_id: '401k' }),
      holding({ security_id: 'b', ticker: 'VTI', account_id: 'roth' }),
    ]);
    expect(out.map(p => p.accountId)).toEqual(['brokerage', 'brokerage', 'roth', '401k']);
  });

  it('composes the normalized synthetic SnapTrade fixture end to end', () => {
    const norm = normalizeSnapTrade(fixture.accounts as unknown as SnapTradeAccountData[]);
    const mapping: Record<string, string> = { 'acct-roth-0001': 'roth', 'acct-401k-0002': '401k' };
    const linked: LinkedHolding[] = norm.holdings.map(h => ({ ...h, account_id: mapping[h.linked_account_id] ?? null }));
    const out = composePositions(state({ positions: [] }), linked);
    expect(out.map(p => `${p.accountId}:${p.ticker}:${p.marketValue}`)).toEqual([
      'roth:CASH:USD:500',
      'roth:VTI:10100',
      'roth:SEC:sec-cit-2050:3000',
      'roth:VMFXX:1000',
      '401k:BND:14500',
    ]);
  });
});

describe('exportState (#401)', () => {
  it('writes every shown position, linked holdings included, and keeps the rest of the state', () => {
    const s = state();
    const shown = composePositions(s, [holding({ security_id: 's-vti', ticker: 'VTI', market_value: 2000 })]);
    const out = exportState(s, shown);
    expect(out.positions).toBe(shown);
    expect(out.positions.some(p => p.accountId === 'roth' && p.ticker === 'VTI' && p.marketValue === 2000)).toBe(true);
    expect({ ...out, positions: s.positions }).toEqual(s);
  });

  it('loads back with the synced set still winning for the linked account', () => {
    const s = state();
    const linked = [holding({ security_id: 's-vti', ticker: 'VTI', market_value: 2000 })];
    const shown = composePositions(s, linked);
    expect(composePositions(exportState(s, shown), linked)).toEqual(shown);
  });
});

describe('newest set wins per account', () => {
  const T = Date.parse('2026-11-20T12:00:00Z');
  const TIMES: SyncTimes = new Map([['roth', T]]);
  const row = (ticker: string, lastUpdatedAt?: number, o: Partial<Position> = {}): Position =>
    ({ accountId: 'roth', ticker, marketValue: 10, ...(lastUpdatedAt === undefined ? {} : { lastUpdatedAt }), ...o });
  const sync = [holding({ security_id: 's1', ticker: 'VTI' }), holding({ security_id: 's2', ticker: 'BND' })];
  const at = (positions: Position[], times = TIMES) => compose(state({ positions }), sync, times).map(p => p.ticker);

  it('manual newer: the whole manual set, nothing from sync', () => {
    // One fresh row makes the set newest, however old the others are.
    expect(at([row('OLD', T - 9e9), row('NEW', T + 1)])).toEqual(['OLD', 'NEW']);
  });

  it('sync newer, the same age, or undated rows: the whole synced set', () => {
    for (const t of [T - 1, T, undefined]) expect(at([row('OLD', t)])).toEqual(['VTI', 'BND']);
  });

  it('part of the account never read: manual rows stay; with none, what was read shows', () => {
    const part = syncTimes([{ accountId: 'roth', lastSyncedAt: '2026-11-20T12:00:00Z' }, { accountId: 'roth', lastSyncedAt: null }]);
    expect(at([row('OLD')], part)).toEqual(['OLD']);
    expect(at([], part)).toEqual(['VTI', 'BND']);
  });

  it('several sources: the oldest one is compared; never read at all is not linked', () => {
    expect([...syncTimes([
      { accountId: 'a', lastSyncedAt: '2026-11-20T12:00:00Z' }, { accountId: 'a', lastSyncedAt: '2026-11-19T12:00:00Z' },
      { accountId: 'b', lastSyncedAt: null }, { accountId: null, lastSyncedAt: '2026-11-20T12:00:00Z' },
    ])]).toEqual([['a', Date.parse('2026-11-19T12:00:00Z')]]);
  });

  it('a lock on a replaced row survives, before and after the row is dropped', () => {
    const s = state({ positions: [row('vti', T - 1, { locked: true }), row('X', T - 1)] });
    const locked = (p: Position[]) => p.filter(x => x.locked).map(x => x.ticker);
    expect(locked(compose(s, sync, TIMES))).toEqual(['VTI']);
    const next = dropReplacedRows(s, TIMES, new Set(['roth']))!;
    expect(next.positions).toEqual([]);
    expect(locked(compose({ ...s, ...next }, sync, TIMES))).toEqual(['VTI']);
  });

  it('drops only replaced rows of the accounts named', () => {
    const s = state({ positions: [row('OLD', T - 1)] });
    expect(dropReplacedRows(s, TIMES, new Set())).toBeNull();
    expect(dropReplacedRows(state({ positions: [row('NEW', T + 1)] }), TIMES, new Set(['roth']))).toBeNull();
    expect(dropReplacedRows(state({ positions: [{ ...row('X'), accountId: '401k' }] }), TIMES, new Set(['roth', '401k']))).toBeNull();
  });

  describe('editPositions', () => {
    const s = state({ positions: [{ accountId: '401k', ticker: 'M', marketValue: 1 }] });
    const before = compose(s, sync, TIMES);
    const edit = (f: (p: Position[]) => Position[]) => editPositions(s, TIMES, before, f(before), T + 50);

    it('editing one value copies the whole account and wins until a newer sync', () => {
      const e = edit(ps => ps.map(p => (p.ticker === 'VTI' ? { ...p, marketValue: 7, edited: true, lastUpdatedAt: T + 50 } : p)));
      expect(e.overwrites).toEqual(['roth']);
      const after = { ...s, ...e };
      expect(compose(after, sync, TIMES).map(p => [p.ticker, p.marketValue])).toEqual([['M', 1], ['VTI', 7], ['BND', 100]]);
      const newer: SyncTimes = new Map([['roth', T + 60]]);
      expect(compose(after, sync, newer).find(p => p.ticker === 'VTI')!.marketValue).toBe(100);
    });

    it('stamps the edit time for display and leaves the ordering stamp alone (#387)', () => {
      const e = edit(ps => ps.map(p => (p.ticker === 'VTI' ? { ...p, marketValue: 7, edited: true } : p)));
      const rows = e.positions.filter(p => p.accountId === 'roth');
      expect(rows.map(p => p.editedAt)).toEqual([T + 50, T + 50]);
      // Ordering is as before: just after the sync, and a newer sync still wins.
      expect(rows.every(p => p.lastUpdatedAt === (TIMES.get('roth') ?? 0) + 1)).toBe(true);
      const newer: SyncTimes = new Map([['roth', T + 60]]);
      expect(compose({ ...s, ...e }, sync, newer).find(p => p.ticker === 'VTI')!.marketValue).toBe(100);
    });

    it('a row differing only in editedAt is not a hand edit (#387)', () => {
      const first = { ...s, ...edit(ps => ps.map(p => (p.ticker === 'VTI' ? { ...p, marketValue: 7 } : p))) };
      const shown = compose(first, sync, TIMES);
      const stamped = shown.map(p => (p.accountId === 'roth' ? { ...p, editedAt: (p.editedAt ?? 0) + 999 } : p));
      expect(sameRows(shown, stamped)).toBe(true);
      expect(editedAccounts(shown, stamped)).toEqual([]);
      // Unchanged rows keep their lock when the account is edited again.
      const again = editPositions(first, TIMES, shown, shown.map(p => (p.ticker === 'BND' ? { ...p, marketValue: 5 } : p)), T + 90);
      expect(again.positions.find(p => p.ticker === 'VTI')!.marketValue).toBe(7);
    });

    it('a row without editedAt (an old save) is stamped the same way', () => {
      const e = edit(ps => ps.map(p => (p.ticker === 'VTI' ? { ...p, marketValue: 7 } : p)));
      expect(e.positions.find(p => p.ticker === 'VTI')!.lastUpdatedAt).toBe((TIMES.get('roth') ?? 0) + 1);
    });

    it('a removal sticks, though no remaining row is newer', () => {
      const e = edit(ps => ps.filter(p => p.ticker !== 'VTI'));
      expect(compose({ ...s, ...e }, sync, TIMES).map(p => p.ticker)).toEqual(['M', 'BND']);
    });

    it('locking asks nothing and stores an override only', () => {
      const e = edit(ps => ps.map(p => (p.ticker === 'VTI' ? { ...p, locked: true } : p)));
      expect([e.overwrites, e.positions]).toEqual([[], s.positions]);
      expect(compose({ ...s, ...e }, sync, TIMES).find(p => p.ticker === 'VTI')!.locked).toBe(true);
    });

    it('unlocking during a manual set sticks after the next sync; a lock the new set lacks is kept', () => {
      const lockedState = { ...s, linkedPositionOverrides: { 'roth:VTI': { locked: true }, 'roth:BND': { locked: true } } };
      const shown = compose(lockedState, sync, TIMES);
      const e = editPositions(lockedState, TIMES, shown, shown.filter(p => p.ticker !== 'BND'), T + 50);
      const unlocked = { ...s, ...e, positions: e.positions.map(p => ({ ...p, locked: false })) };
      const newer: SyncTimes = new Map([['roth', T + 60]]);
      const next = dropReplacedRows(unlocked, newer, new Set(['roth']))!;
      expect(compose({ ...s, ...next }, sync, newer).filter(p => p.locked).map(p => p.ticker)).toEqual(['BND']);
    });

    it('clearing a synced account is refused', () => {
      const e = edit(ps => ps.filter(p => p.accountId !== 'roth'));
      expect([e.refused, e.overwrites, e.positions]).toEqual([['roth'], [], s.positions]);
    });

    it('editing a manual account stores nothing synced', () => {
      const e = edit(ps => ps.map(p => (p.ticker === 'M' ? { ...p, marketValue: 2 } : p)));
      expect([e.overwrites, e.positions]).toEqual([[], [{ accountId: '401k', ticker: 'M', marketValue: 2 }]]);
    });

    describe('sequences', () => {
      type S = ComposeState;
      const step = (st: S, f: (p: Position[]) => Position[], now: number, times = TIMES, hold = sync): S => {
        const shown = compose(st, hold, times);
        return { ...st, ...editPositions(st, times, shown, f(shown), now) };
      };
      const tickers = (st: S, times = TIMES, hold = sync) =>
        compose(st, hold, times).filter(p => p.accountId === 'roth').map(p => p.ticker + (p.locked ? '*' : ''));
      const bnd = (ps: Position[], o: Partial<Position>) => ps.map(p => (p.ticker === 'BND' ? { ...p, ...o } : p));
      const vti = (ps: Position[], o: Partial<Position>) => ps.map(p => (p.ticker === 'VTI' ? { ...p, ...o } : p));

      it('edit a row, then delete it: the manual set stays', () => {
        let st = step(s, ps => vti(ps, { marketValue: 1, lastUpdatedAt: T + 50 }), T + 50);
        st = step(st, ps => ps.filter(p => p.ticker !== 'VTI'), T + 60);
        expect(tickers(st)).toEqual(['BND']);
      });

      it('add a row, then remove it: the manual set stays', () => {
        let st = step(s, ps => [...ps, row('NEW', T + 50)], T + 50);
        st = step(st, ps => ps.filter(p => p.ticker !== 'NEW'), T + 60);
        expect(st.positions.filter(p => p.accountId === 'roth')).toHaveLength(2);
      });

      it('two sources: an edit outlives a sync of one that is older than it', () => {
        const times = syncTimes([100, 200].map(n => ({ accountId: 'roth', lastSyncedAt: new Date(n).toISOString() })));
        const hold = [holding({ security_id: 'a', ticker: 'VTI', as_of: new Date(100).toISOString() }),
          holding({ security_id: 'b', ticker: 'X', as_of: new Date(200).toISOString() }),
          holding({ security_id: 'c', ticker: 'BND', as_of: new Date(200).toISOString() })];
        const st = step(s, ps => ps.filter(p => p.ticker !== 'X'), 300, times, hold);
        expect(tickers(st, new Map([['roth', 200]]), hold)).toEqual(['VTI', 'BND']);
        expect(tickers(st, new Map([['roth', 300]]), hold)).toEqual(['VTI', 'X', 'BND']);
      });

      it('a device clock behind the sync still wins, at once and on the next edit', () => {
        let st = step(s, ps => ps.filter(p => p.ticker !== 'VTI'), T - 1000);
        expect(tickers(st)).toEqual(['BND']);
        st = step(st, ps => bnd(ps, { marketValue: 5, lastUpdatedAt: T - 900 }), T - 900);
        expect(tickers(st)).toEqual(['BND']);
      });

      it('a device clock ahead of the server: a later sync still replaces the edit (#327)', () => {
        const DAY = 86_400_000;
        let st = step(s, ps => ps.filter(p => p.ticker !== 'VTI'), T + 30 * DAY);
        expect(tickers(st)).toEqual(['BND']);
        // Dated just after what the server had, not a month ahead.
        expect(Math.max(...st.positions.filter(p => p.accountId === 'roth').map(p => p.lastUpdatedAt!))).toBeLessThanOrEqual(T + 1);
        expect(tickers(st, new Map([['roth', T + 60]]))).toEqual(['VTI', 'BND']);
        // Editing again keeps it current, still not in the future.
        st = step(st, ps => bnd(ps, { marketValue: 5 }), T + 31 * DAY);
        expect(tickers(st)).toEqual(['BND']);
        expect(tickers(st, new Map([['roth', T + 60]]))).toEqual(['VTI', 'BND']);
      });

      it('the last lock choice wins across manual and synced sets', () => {
        const newer: SyncTimes = new Map([['roth', T + 1000]]);
        const all = new Set(['roth']);
        let st = step(s, ps => vti(ps, { locked: true }), T + 1);
        st = step(st, ps => vti(ps, { locked: false }), T + 2);
        st = step(st, ps => bnd(ps, { marketValue: 3 }), T + 3);
        st = step(st, ps => vti(ps, { locked: true }), T + 4);
        expect(tickers(st, newer)).toEqual(['VTI*', 'BND']);
        expect(tickers({ ...st, ...dropReplacedRows(st, newer, all) }, newer)).toEqual(['VTI*', 'BND']);
        // Rows kept (incomplete sync): toggling what is shown still works.
        st = step(st, ps => vti(ps, { locked: false }), T + 2000, newer);
        expect(tickers(st, newer)).toEqual(['VTI', 'BND']);
        expect(tickers({ ...st, ...dropReplacedRows(st, newer, all) }, newer)).toEqual(['VTI', 'BND']);
      });

      it('a lowercase ID keeps its lock when its row is dropped', () => {
        const hold = [holding({ security_id: '2bcd-ef', ticker: null })];
        const st = state({ positions: [row('SEC:2bcd-ef', T - 1, { locked: true })] });
        expect(tickers({ ...st, ...dropReplacedRows(st, TIMES, new Set(['roth'])) }, TIMES, hold)).toEqual(['SEC:2bcd-ef*']);
        // Typed tickers are uppercased.
        expect(tickers({ ...s, linkedPositionOverrides: { 'roth:SEC:2BCD-EF': { locked: true } } }, TIMES, hold)).toEqual(['SEC:2bcd-ef*']);
      });

      it('a CSV over a synced or manual set keeps locks', () => {
        let st = step(s, ps => vti(ps, { locked: true }), T + 1);
        const csv = (n: number) => (ps: Position[]) => [...ps.filter(p => p.accountId !== 'roth'), row('VTI', n, { marketValue: n })];
        st = step(st, csv(T + 50), T + 50);
        expect(tickers(st)).toEqual(['VTI*']);
        st = step(st, csv(T + 60), T + 60);
        expect(tickers(st)).toEqual(['VTI*']);
      });

      it('editing a row leaves locks on other rows alone; a renamed row keeps its own', () => {
        const lots = { ...s, positions: [row('VTI', T + 5, { locked: true }), row('VTI', T + 5, { marketValue: 2 }), row('BND', T + 5)],
          linkedPositionOverrides: { 'roth:OLD': { locked: true } } };
        let st = step(lots, ps => bnd(ps, { marketValue: 4, edited: true }), T + 50);
        expect(tickers(st)).toEqual(['VTI*', 'VTI', 'BND']);
        st = step(st, ps => bnd(ps, { ticker: 'OLD', edited: true }), T + 60);
        expect(tickers(st)).toEqual(['VTI*', 'VTI', 'OLD']);
      });

      it('a locked row deleted from a manual set is locked if a sync brings it back', () => {
        let st = step(s, ps => vti(ps, { locked: true }), T + 1);
        st = step(st, ps => bnd(ps, { marketValue: 3 }), T + 2);
        st = step(st, ps => ps.filter(p => p.ticker !== 'VTI'), T + 3);
        expect(tickers(st, new Map([['roth', T + 1000]]))).toEqual(['VTI*', 'BND']);
      });

      it('clearing a manual set goes back to the synced one, with locks', () => {
        let st = step(s, ps => vti(ps, { marketValue: 1 }), T + 50);
        st = step(st, ps => vti(ps, { locked: true }), T + 60);
        const shown = compose(st, sync, TIMES);
        const e = editPositions(st, TIMES, shown, shown.filter(p => p.accountId !== 'roth'), T + 70);
        expect([e.reverts, e.refused]).toEqual([['roth'], []]);
        expect(tickers({ ...st, ...e })).toEqual(['VTI*', 'BND']);
      });
    });

    it('refusing one account keeps the changes to others', () => {
      const e = edit(() => [{ accountId: '401k', ticker: 'M', marketValue: 9 }]);
      expect([e.refused, e.positions[0].marketValue]).toEqual([['roth'], 9]);
    });

    it('nothing linked (guests): the edit is stored as given', () => {
      const after = [row('A'), row('B')];
      expect(editPositions(s, new Map(), s.positions, after, 1).positions).toEqual(after);
    });
  });
});

describe('combineSameTicker (#234, CSV import)', () => {
  it('sums same account + ticker rows in first-seen order, keeping other rows apart', () => {
    const out = combineSameTicker([
      { accountId: 'a', ticker: 'VTI', marketValue: 100, costBasis: 80, price: 10, description: 'Total market' },
      { accountId: 'a', ticker: 'BND', marketValue: 30 },
      { accountId: 'a', ticker: 'VTI', marketValue: 50, costBasis: 40, price: 10 },
      { accountId: 'b', ticker: 'VTI', marketValue: 7 },
    ]);
    expect(out).toEqual([
      { accountId: 'a', ticker: 'VTI', marketValue: 150, costBasis: 120, price: 10, description: 'Total market' },
      { accountId: 'a', ticker: 'BND', marketValue: 30 },
      { accountId: 'b', ticker: 'VTI', marketValue: 7 },
    ]);
  });

  it('drops cost basis unless every row has it, and price unless the rows agree', () => {
    const [p] = combineSameTicker([
      { accountId: 'a', ticker: 'VTI', marketValue: 100, costBasis: 80, price: 10 },
      { accountId: 'a', ticker: 'VTI', marketValue: 50, price: 11 },
    ]);
    expect(p).toEqual({ accountId: 'a', ticker: 'VTI', marketValue: 150 });
  });
});

describe('removableIds (#335)', () => {
  it('rows go without asking only when the synced set is complete and not empty', () => {
    const times: SyncTimes = new Map([['roth', 1], ['ira', 1], ['k', 1]]);
    const accounts = [
      { accountId: 'roth', holdingsComplete: true },
      { accountId: 'ira', holdingsComplete: true },
      { accountId: 'k', holdingsComplete: false },
    ];
    const held = [{ account_id: 'roth' }, { account_id: 'k' }];
    expect([...removableIds(times, accounts, held)]).toEqual(['roth']);
  });
});
