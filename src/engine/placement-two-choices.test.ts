// A class lists at most two placement choices; stocks end in taxable (#419).
import { describe, it, expect } from 'vitest';
import { placementTargetsOf } from './placement';
import { DEFAULT_STRATEGY, MAX_PLACEMENT_CHOICES } from './strategy';
import { rebalance } from './rebalance';
import type { Account, Strategy } from './types';

const withPlacement = (placement: Partial<Strategy['placement']>): Strategy =>
  ({ ...DEFAULT_STRATEGY, placement: { ...DEFAULT_STRATEGY.placement, ...placement } as Strategy['placement'] });

describe('placementTargetsOf (#419)', () => {
  it('no default lists more than two choices', () => {
    for (const [ac, list] of Object.entries(DEFAULT_STRATEGY.placement)) {
      expect(list.length, ac).toBeLessThanOrEqual(MAX_PLACEMENT_CHOICES);
    }
  });

  it('adds taxable as the last home of a stock class', () => {
    expect(placementTargetsOf(DEFAULT_STRATEGY, 'US_LARGE_CAP')).toEqual(['TAX_FREE', 'TAX_DEFERRED', 'TAXABLE']);
    expect(placementTargetsOf(DEFAULT_STRATEGY, 'EMERGING_INTL')).toEqual(['TAX_FREE', 'TAX_DEFERRED', 'TAXABLE']);
  });

  it('puts any other sheltered account ahead of taxable when the list does not cover them', () => {
    expect(placementTargetsOf(withPlacement({ DEVELOPED_EUROPE: ['TAX_FREE'] }), 'DEVELOPED_EUROPE')).toEqual(['TAX_FREE', 'TAX_ADVANTAGED', 'TAXABLE']);
    expect(placementTargetsOf(withPlacement({ US_MID_CAP: ['TAX_ADVANTAGED'] }), 'US_MID_CAP')).toEqual(['TAX_ADVANTAGED', 'TAXABLE']);
  });

  it('leaves a stock list that already names taxable as it is', () => {
    expect(placementTargetsOf(DEFAULT_STRATEGY, 'DEVELOPED_INTL')).toEqual(['TAX_DEFERRED', 'TAXABLE']);
    expect(placementTargetsOf(withPlacement({ US_MID_CAP: ['TAXABLE', 'TAX_FREE'] }), 'US_MID_CAP')).toEqual(['TAXABLE', 'TAX_FREE']);
  });

  it('does not add taxable for other classes', () => {
    expect(placementTargetsOf(DEFAULT_STRATEGY, 'PRECIOUS_METALS')).toEqual(['TAX_FREE', 'TAX_DEFERRED']);
    expect(placementTargetsOf(DEFAULT_STRATEGY, 'REAL_ESTATE')).toEqual(['TAX_FREE', 'TAX_DEFERRED']);
    expect(placementTargetsOf(DEFAULT_STRATEGY, 'US_CORP_BOND')).toEqual(['TAX_DEFERRED']);
  });

  it('keeps "no preference" empty', () => {
    expect(placementTargetsOf(withPlacement({ US_LARGE_CAP: [] }), 'US_LARGE_CAP')).toEqual([]);
  });
});

describe('stocks that overflow their choices go to sheltered room before taxable (#419)', () => {
  const targets = Object.fromEntries(Object.keys(DEFAULT_STRATEGY.targets).map(k => [k, 0])) as Strategy['targets'];
  const plan = (accts: [string, string, number][]) => {
    const strategy = {
      ...DEFAULT_STRATEGY, targets: { ...targets, US_LARGE_CAP: 0.6, CASH: 0.4 }, toleranceAbs: 0, minTradeUsd: 0,
      placement: { ...DEFAULT_STRATEGY.placement, US_LARGE_CAP: ['TAX_DEFERRED'], CASH: [] },
    } as unknown as Strategy;
    const accounts = accts.map(([id, type, newCash]) => ({ id, name: id, institution: 'Sample', type, newCash })) as Account[];
    return rebalance(accounts, [], strategy).trades.filter(t => t.deltaUsd !== 0).map(t => `${t.accountId}:${t.assetClass}:${Math.round(t.deltaUsd)}`).sort();
  };

  it('a class listing only tax-deferred overflows into the Roth, not taxable', () => {
    expect(plan([['ira', 'TRADITIONAL_IRA', 20_000], ['roth', 'ROTH_IRA', 40_000], ['tax', 'TAXABLE', 40_000]]))
      .toEqual(['ira:US_LARGE_CAP:20000', 'roth:US_LARGE_CAP:40000', 'tax:CASH:40000']);
  });

  it('with a small taxable account the rest lands wherever there is room', () => {
    expect(plan([['ira', 'TRADITIONAL_IRA', 20_000], ['tax', 'TAXABLE', 5_000], ['edu', 'FIVE_TWENTY_NINE', 75_000]]))
      .toEqual(['edu:CASH:40000', 'edu:US_LARGE_CAP:35000', 'ira:US_LARGE_CAP:20000', 'tax:US_LARGE_CAP:5000']);
  });
});

describe('a two-choice stock list plans the same as the old three-choice list (#419)', () => {
  // Gold and large cap compete for one 401(k). Gold has only tax-advantaged homes,
  // so it must get the 401(k) and large cap must take the taxable account.
  const accounts = [
    { id: 'k401', name: '401k', institution: 'Sample', type: 'FOUR_OH_ONE_K', newCash: 10_000 },
    { id: 'tax', name: 'Brokerage', institution: 'Sample', type: 'TAXABLE', newCash: 10_000 },
  ] as Account[];
  const targets = Object.fromEntries(Object.keys(DEFAULT_STRATEGY.targets).map(k => [k, 0])) as Strategy['targets'];
  const base: Strategy = { ...DEFAULT_STRATEGY, targets: { ...targets, US_LARGE_CAP: 0.5, PRECIOUS_METALS: 0.5 }, toleranceAbs: 0, minTradeUsd: 0 };
  const plan = (s: Strategy) => {
    const r = rebalance(accounts, [], s);
    return {
      trades: r.trades.filter(t => t.deltaUsd !== 0).map(t => `${t.accountId}:${t.assetClass}:${Math.round(t.deltaUsd)}`).sort(),
      spill: r.flags.filter(f => f.kind === 'PLACEMENT_SPILLOVER').length,
    };
  };

  it('gold gets the 401(k), large cap goes to taxable, and nothing is flagged', () => {
    const two = plan(base);
    expect(two.trades).toEqual(['k401:PRECIOUS_METALS:10000', 'tax:US_LARGE_CAP:10000']);
    expect(two.spill).toBe(0);
  });

  it('matches the plan from a list that spells out taxable as a third choice', () => {
    const three = plan({ ...base, placement: { ...base.placement, US_LARGE_CAP: ['TAX_FREE', 'TAX_DEFERRED', 'TAXABLE'] } });
    expect(plan(base).trades).toEqual(three.trades);
  });
});
