import { describe, it, expect } from 'vitest';
import { checkAccountNets, checkDriftNotWorse, householdDrift } from './selfCheck';
import { zeroByClass } from './utils';
import type { AssetClass, Trade } from './types';

// Issue #297: end-of-run self-checks. Exercised directly with synthetic trade
// lists, because once the engine bugs they guard against are fixed, no input
// should reach them through rebalance().

const trade = (accountId: string, assetClass: AssetClass, deltaUsd: number): Trade =>
  ({ accountId, assetClass, deltaUsd, inTaxableAccount: false });

const values = (v: Partial<Record<AssetClass, number>>) => ({ ...zeroByClass(), ...v });

describe('Goal 3: ACCOUNT_NET self-check (#297)', () => {
  it('passes a balanced pure rebalance', () => {
    const trades = [trade('roth', 'US_LARGE_CAP', -1_000), trade('roth', 'FIXED_INCOME', 1_000)];
    expect(checkAccountNets(trades, [{ accountId: 'roth', expectedNetUsd: 0 }])).toEqual([]);
  });

  it('flags buys that exceed the account cash flow (the #300 shape)', () => {
    const trades = [trade('roth', 'DEVELOPED_INTL', -1_100), trade('roth', 'FIXED_INCOME', 1_900)];
    expect(checkAccountNets(trades, [{ accountId: 'roth', expectedNetUsd: 0 }])).toEqual([
      { kind: 'ENGINE_CHECK_FAILED', check: 'ACCOUNT_NET', accountId: 'roth', expectedNetUsd: 0, actualNetUsd: 800 },
    ]);
  });

  it('flags sells whose proceeds have nowhere to go (the #301 shape)', () => {
    const trades = [trade('k', 'US_LARGE_CAP', -50_000), trade('k', 'FIXED_INCOME', -50_000), trade('k', 'DEVELOPED_INTL', 50_000)];
    const flags = checkAccountNets(trades, [{ accountId: 'k', expectedNetUsd: 0 }]);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ check: 'ACCOUNT_NET', accountId: 'k', actualNetUsd: -50_000 });
  });

  it('flags a withdrawal that is over- or under-raised', () => {
    const over = [trade('ira', 'US_LARGE_CAP', -3_000)];
    const under = [trade('ira', 'US_LARGE_CAP', -1_000)];
    expect(checkAccountNets(over, [{ accountId: 'ira', expectedNetUsd: -2_000 }])).toHaveLength(1);
    expect(checkAccountNets(under, [{ accountId: 'ira', expectedNetUsd: -2_000 }])).toHaveLength(1);
  });

  it('allows part of a contribution to stay undeployed as cash', () => {
    expect(checkAccountNets([], [{ accountId: 'ira', expectedNetUsd: 100_000 }])).toEqual([]);
    const partial = [trade('ira', 'US_LARGE_CAP', 40_000)];
    expect(checkAccountNets(partial, [{ accountId: 'ira', expectedNetUsd: 100_000 }])).toEqual([]);
  });

  it('ignores sub-dollar float noise', () => {
    const trades = [trade('roth', 'US_LARGE_CAP', -1_000), trade('roth', 'FIXED_INCOME', 1_000.4)];
    expect(checkAccountNets(trades, [{ accountId: 'roth', expectedNetUsd: 0 }])).toEqual([]);
  });
});

describe('Goal 4: DRIFT_WORSE self-check (#297)', () => {
  const targets = values({ US_LARGE_CAP: 0.7, FIXED_INCOME: 0.3 });

  it('measures drift with unheld cash counted as CASH', () => {
    // 50k LC + 50k FI + 0 unheld vs 70/30 → |0.5−0.7| + |0.5−0.3| = 0.4
    expect(householdDrift(values({ US_LARGE_CAP: 50_000, FIXED_INCOME: 50_000 }), 100_000, targets)).toBeCloseTo(0.4, 9);
    // 10k of idle cash shows up as a 10% CASH deviation.
    expect(householdDrift(values({ US_LARGE_CAP: 63_000, FIXED_INCOME: 27_000 }), 100_000, targets)).toBeCloseTo(0.2, 9);
  });

  it('flags a plan that moves the household away from target (the #302 shape)', () => {
    const current = values({ US_LARGE_CAP: 50_000, FIXED_INCOME: 50_000 });
    const trades = [trade('tax', 'US_LARGE_CAP', -30_000), trade('tax', 'FIXED_INCOME', 30_000)];
    const flags = checkDriftNotWorse(current, trades, 100_000, targets, 250);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ check: 'DRIFT_WORSE' });
    if (flags[0].kind === 'ENGINE_CHECK_FAILED' && flags[0].check === 'DRIFT_WORSE') {
      expect(flags[0].currentDrift).toBeCloseTo(0.4, 9);
      expect(flags[0].projectedDrift).toBeCloseTo(1.0, 9);
    }
  });

  it('passes a plan that improves drift', () => {
    const current = values({ US_LARGE_CAP: 50_000, FIXED_INCOME: 50_000 });
    const trades = [trade('tax', 'US_LARGE_CAP', 20_000), trade('tax', 'FIXED_INCOME', -20_000)];
    expect(checkDriftNotWorse(current, trades, 100_000, targets, 250)).toEqual([]);
  });

  it('tolerates a worsening smaller than one minimum trade', () => {
    const current = values({ US_LARGE_CAP: 70_000, FIXED_INCOME: 30_000 });
    const trades = [trade('tax', 'US_LARGE_CAP', -100), trade('tax', 'FIXED_INCOME', 100)];
    expect(checkDriftNotWorse(current, trades, 100_000, targets, 250)).toEqual([]);
  });
});
