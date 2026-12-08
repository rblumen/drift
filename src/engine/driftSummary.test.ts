import { describe, it, expect } from 'vitest';
import { summarizeDrift } from './driftSummary';
import { zeroByClass } from './utils';
import type { AssetClass, Strategy } from './types';

function weights(w: Partial<Record<AssetClass, number>>): Record<AssetClass, number> {
  return { ...zeroByClass(), ...w };
}

const strategy = {
  targets: weights({ US_LARGE_CAP: 0.6, FIXED_INCOME: 0.35, ALTERNATIVES: 0.05 }),
  toleranceAbs: 0.05,
  toleranceRel: 0.25,
  minTradeUsd: 100,
} as unknown as Strategy;

describe('summarizeDrift (#326)', () => {
  it('counts parent-level sleeves like any other class', () => {
    // FIXED_INCOME and ALTERNATIVES are parent classes; they are targeted directly
    // under the default strategy, so their drift must count.
    const s = summarizeDrift({
      currentWeights: weights({ US_LARGE_CAP: 0.6, FIXED_INCOME: 0.25, ALTERNATIVES: 0.15 }),
      projectedWeights: strategy.targets,
      strategy,
      householdValue: 100_000,
    });
    expect(s.classes.map(c => c.assetClass)).toEqual(['US_LARGE_CAP', 'FIXED_INCOME', 'ALTERNATIVES']);
    expect(s.maxDrift).toBeCloseTo(0.10, 10);
    expect(s.maxProjectedDrift).toBe(0);
    expect(s.outOfBandCount).toBe(2);
    expect(s.classes.find(c => c.assetClass === 'FIXED_INCOME')!.drift).toBeCloseTo(-0.10, 10);
  });

  it('uses the tighter 5/25 band: a small sleeve trips its relative band', () => {
    // ALTERNATIVES 5% target → relative band 1.25%; 1.5pp of drift is out of band
    // although it is well inside the 5pp absolute band.
    const s = summarizeDrift({
      currentWeights: weights({ US_LARGE_CAP: 0.585, FIXED_INCOME: 0.35, ALTERNATIVES: 0.065 }),
      projectedWeights: strategy.targets,
      strategy,
      householdValue: 100_000,
    });
    expect(s.classes.filter(c => c.outOfBand).map(c => c.assetClass)).toEqual(['ALTERNATIVES']);
  });

  it('ignores a deviation too small to trade (below minTradeUsd)', () => {
    // $40 of stray cash in a 0%-target class: relative band 0, but not actionable.
    const s = summarizeDrift({
      currentWeights: weights({ US_LARGE_CAP: 0.5996, FIXED_INCOME: 0.35, ALTERNATIVES: 0.05, CASH: 0.0004 }),
      projectedWeights: strategy.targets,
      strategy,
      householdValue: 100_000,
    });
    expect(s.classes.some(c => c.assetClass === 'CASH')).toBe(true);
    expect(s.outOfBandCount).toBe(0);
  });

  it('is empty for an empty household', () => {
    const s = summarizeDrift({
      currentWeights: zeroByClass(), projectedWeights: zeroByClass(),
      strategy: { ...strategy, targets: zeroByClass() }, householdValue: 0,
    });
    expect(s).toEqual({ classes: [], maxDrift: 0, maxProjectedDrift: 0, outOfBandCount: 0 });
  });
});
