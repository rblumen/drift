// #325: the Strategy screen and the schema share one target-sum tolerance.
import { describe, it, expect } from 'vitest';
import { normalizeTargets } from './StrategyPanel';
import { parseAppState, targetSumOk, TARGET_SUM_TOLERANCE } from '../ingest/schema';
import { DEFAULT_APP_STATE } from '../store';
import { ALL_ASSET_CLASSES, type AssetClass } from '../engine/types';

function targetsSumming(total: number): Record<AssetClass, number> {
  const t = Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, 0])) as Record<AssetClass, number>;
  t.US_TOTAL_MARKET = total; // required classes stay present at 0
  return t;
}

describe('target sum tolerance (#325)', () => {
  it('weights summing to 99.9 are accepted by the schema, like the screen accepts them', () => {
    expect(targetSumOk(0.999)).toBe(true);
    expect(targetSumOk(1.001)).toBe(true);
    const state = { ...DEFAULT_APP_STATE, strategy: { ...DEFAULT_APP_STATE.strategy, targets: targetsSumming(0.999) } };
    expect(() => parseAppState(state)).not.toThrow();
  });

  it('rejects a total outside the tolerance', () => {
    expect(targetSumOk(1 - TARGET_SUM_TOLERANCE * 2)).toBe(false);
    expect(targetSumOk(1.01)).toBe(false);
  });

  it('normalizeTargets rescales an in-tolerance total to exactly 1 and leaves 1 alone', () => {
    const out = normalizeTargets(targetsSumming(0.999), 0.999);
    expect(Object.values(out).reduce((s, v) => s + v, 0)).toBeCloseTo(1, 12);
    const exact = targetsSumming(1);
    expect(normalizeTargets(exact, 1)).toBe(exact);
  });
});
