// Built-in splits for total-international funds (#417).
import { describe, it, expect } from 'vitest';
import { TOTAL_INTERNATIONAL_FUNDS, builtinBlendFor, withBuiltinBlends } from './totalInternationalFunds';
import { BUILTIN_CLASS_MAP } from '../engine/classify';
import { rebalance } from '../engine/rebalance';
import { DEFAULT_STRATEGY } from '../engine/strategy';
import type { Account, Position, Strategy } from '../engine/types';

describe('total-international fund table (#417)', () => {
  it('every split sums to 1 and has both a developed and an emerging part', () => {
    for (const [ticker, blend] of Object.entries(TOTAL_INTERNATIONAL_FUNDS)) {
      const sum = Object.values(blend.composition).reduce((s, w) => s + (w ?? 0), 0);
      expect(sum, ticker).toBeCloseTo(1, 9);
      expect(blend.composition.DEVELOPED_INTL, ticker).toBeGreaterThan(0.5);
      expect(blend.composition.EMERGING_INTL, ticker).toBeGreaterThan(0.1);
    }
  });

  it('every fund is also in the class map, as the class it counts as when the split is off', () => {
    for (const [ticker, blend] of Object.entries(TOTAL_INTERNATIONAL_FUNDS)) {
      expect(BUILTIN_CLASS_MAP[ticker], ticker).toBe(blend.singleClass);
    }
  });

  it('finds a fund whatever the ticker case', () => {
    expect(builtinBlendFor('vxus')?.composition).toEqual(TOTAL_INTERNATIONAL_FUNDS.VXUS.composition);
    expect(builtinBlendFor('VEA')).toBeUndefined();
  });
});

describe('withBuiltinBlends (#417)', () => {
  it('adds the built-in split for a fund the user has not decided about', () => {
    expect(withBuiltinBlends({}).VXUS).toEqual({ DEVELOPED_INTL: 0.74, EMERGING_INTL: 0.26 });
  });

  it("keeps the user's own split", () => {
    const mine = { VXUS: { DEVELOPED_INTL: 0.8, EMERGING_INTL: 0.2 } };
    expect(withBuiltinBlends(mine).VXUS).toEqual(mine.VXUS);
  });

  it('leaves out a fund the user assigned to one class', () => {
    const out = withBuiltinBlends({}, { VXUS: 'DEVELOPED_INTL' });
    expect(out.VXUS).toBeUndefined();
    expect(out.IXUS).toBeDefined();
  });

  it("does not change the user's map", () => {
    const mine = { FDKLX: { US_TOTAL_MARKET: 0.6, FIXED_INCOME: 0.4 } };
    const out = withBuiltinBlends(mine);
    expect(Object.keys(mine)).toEqual(['FDKLX']);
    expect(out.FDKLX).toBe(mine.FDKLX);
  });
});

describe('a total-international fund counts toward emerging markets (#417)', () => {
  const accounts = [{ id: 'ira', name: 'IRA', institution: 'Schwab', type: 'TRADITIONAL_IRA' }] as Account[];
  const positions: Position[] = [
    { accountId: 'ira', ticker: 'VXUS', marketValue: 100_000 },
    { accountId: 'ira', ticker: 'VOO',  marketValue: 100_000 },
  ];
  const targets = Object.fromEntries(Object.keys(DEFAULT_STRATEGY.targets).map(k => [k, 0])) as Strategy['targets'];
  const strategy: Strategy = {
    ...DEFAULT_STRATEGY,
    targets: { ...targets, US_LARGE_CAP: 0.5, DEVELOPED_INTL: 0.37, EMERGING_INTL: 0.13 },
  };

  it('without the split the household looks like it holds no emerging markets', () => {
    const r = rebalance(accounts, positions, strategy, {}, {});
    expect(r.currentWeights.EMERGING_INTL).toBeCloseTo(0, 9);
  });

  it('with the split it holds 13%, on target, and nothing trades', () => {
    const r = rebalance(accounts, positions, strategy, {}, withBuiltinBlends({}));
    expect(r.currentWeights.EMERGING_INTL).toBeCloseTo(0.13, 9);
    expect(r.currentWeights.DEVELOPED_INTL).toBeCloseTo(0.37, 9);
    expect(r.trades.filter(t => Math.abs(t.deltaUsd) > 0)).toEqual([]);
  });
});
