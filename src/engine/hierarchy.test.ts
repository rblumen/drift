import { describe, it, expect } from 'vitest';
import { synthesizeImplicitDecompositions, splitMixedParentTargets, normalizeDecompositions, blendWeightsOff, blendWeightSum } from './hierarchy';
import { makeClassifier } from './classify';
import type { Position, FundDecomposition } from './types';

const classify = makeClassifier();

// synthesizeImplicitDecompositions turns a held broad fund (one that classifies
// to a PARENT class) into an implicit single-sleeve blended fund { P: 1.0 }, so
// it flows through the existing blended-fund machinery (issue #215).
describe('synthesizeImplicitDecompositions (issue #215)', () => {
  it('synthesizes { US_TOTAL_MARKET: 1 } for a held total-market fund', () => {
    const positions: Position[] = [{ accountId: 'a', ticker: 'SWTSX', marketValue: 100_000 }];
    const out = synthesizeImplicitDecompositions(positions, {}, classify);
    expect(out.SWTSX).toEqual({ US_TOTAL_MARKET: 1 });
  });

  it('synthesizes broad FI and developed-intl funds; skips a child-class fund', () => {
    const positions: Position[] = [
      { accountId: 'a', ticker: 'BND', marketValue: 10_000 },  // FIXED_INCOME (parent)
      { accountId: 'a', ticker: 'VXUS', marketValue: 10_000 }, // DEVELOPED_INTL (parent)
      { accountId: 'a', ticker: 'GLD', marketValue: 10_000 },  // PRECIOUS_METALS (a child of ALTERNATIVES)
    ];
    const out = synthesizeImplicitDecompositions(positions, {}, classify);
    expect(out.BND).toEqual({ FIXED_INCOME: 1 });
    expect(out.VXUS).toEqual({ DEVELOPED_INTL: 1 });
    // GLD classifies to PRECIOUS_METALS (a CHILD), so it is NOT synthesized —
    // trading a single-sleeve fund is already exact.
    expect(out.GLD).toBeUndefined();
  });

  it('does NOT synthesize for a leaf-class fund (FXAIX → US_LARGE_CAP)', () => {
    const positions: Position[] = [{ accountId: 'a', ticker: 'FXAIX', marketValue: 100_000 }];
    const out = synthesizeImplicitDecompositions(positions, {}, classify);
    expect(out.FXAIX).toBeUndefined();
  });

  it('leaves an explicit decomposition untouched (explicit wins)', () => {
    const explicit: Record<string, FundDecomposition> = { SWTSX: { US_LARGE_CAP: 0.5, FIXED_INCOME: 0.5 } };
    const positions: Position[] = [{ accountId: 'a', ticker: 'SWTSX', marketValue: 100_000 }];
    const out = synthesizeImplicitDecompositions(positions, explicit, classify);
    expect(out.SWTSX).toEqual({ US_LARGE_CAP: 0.5, FIXED_INCOME: 0.5 });
  });

  it('does NOT synthesize for a locked broad-fund position', () => {
    const positions: Position[] = [{ accountId: 'a', ticker: 'SWTSX', marketValue: 100_000, locked: true }];
    const out = synthesizeImplicitDecompositions(positions, {}, classify);
    expect(out.SWTSX).toBeUndefined();
  });

  it('does NOT synthesize for an unmapped ticker', () => {
    const positions: Position[] = [{ accountId: 'a', ticker: 'NOPE', marketValue: 100_000 }];
    const out = synthesizeImplicitDecompositions(positions, {}, classify);
    expect(out.NOPE).toBeUndefined();
  });

  it('returns the SAME map reference when nothing is synthesized (simple portfolios unchanged)', () => {
    const decomps: Record<string, FundDecomposition> = {};
    const positions: Position[] = [{ accountId: 'a', ticker: 'FXAIX', marketValue: 100_000 }];
    expect(synthesizeImplicitDecompositions(positions, decomps, classify)).toBe(decomps);
  });

  it('is case-insensitive on the ticker key', () => {
    const positions: Position[] = [{ accountId: 'a', ticker: 'swtsx', marketValue: 100_000 }];
    const out = synthesizeImplicitDecompositions(positions, {}, classify);
    expect(out.SWTSX).toEqual({ US_TOTAL_MARKET: 1 });
  });
});

describe('normalizeDecompositions (issue #321)', () => {
  it('rescales weights to sum to 1 and drops non-positive slices', () => {
    const out = normalizeDecompositions({
      A: { US_LARGE_CAP: 0.597, FIXED_INCOME: 0.398 },
      B: { US_LARGE_CAP: 1.05, FIXED_INCOME: -0.05 },
    });
    expect(out.A.US_LARGE_CAP).toBeCloseTo(0.6, 12);
    expect(out.A.FIXED_INCOME).toBeCloseTo(0.4, 12);
    expect(out.B).toEqual({ US_LARGE_CAP: 1 });
  });

  it('drops a decomposition with no positive weight', () => {
    const out = normalizeDecompositions({ Z: { US_LARGE_CAP: 0 } });
    expect(out.Z).toBeUndefined();
  });

  it('returns the same map when every decomposition already sums to 1', () => {
    const d: Record<string, FundDecomposition> = { A: { US_LARGE_CAP: 0.6, FIXED_INCOME: 0.4 } };
    expect(normalizeDecompositions(d)).toBe(d);
  });
});

describe('blendWeightsOff: off by more than rounding (issue #321)', () => {
  it('is false within half a point of 100% and true beyond it', () => {
    expect(blendWeightsOff({ US_LARGE_CAP: 0.6, FIXED_INCOME: 0.4 })).toBe(false);
    expect(blendWeightsOff({ US_LARGE_CAP: 0.597, FIXED_INCOME: 0.398 })).toBe(false); // 99.5%
    expect(blendWeightsOff({ US_LARGE_CAP: 0.6, FIXED_INCOME: 0.2 })).toBe(true);     // 80%
    expect(blendWeightsOff({ US_LARGE_CAP: 0.7, FIXED_INCOME: 0.4 })).toBe(true);     // 110%
    expect(blendWeightSum({ US_LARGE_CAP: 0.6, FIXED_INCOME: 0.2 })).toBeCloseTo(0.8, 12);
  });

  it('roundingOnly rescales rounding error and leaves a larger gap as stored', () => {
    const d: Record<string, FundDecomposition> = {
      ROUND: { US_LARGE_CAP: 0.597, FIXED_INCOME: 0.398 },
      GAP: { US_LARGE_CAP: 0.6, FIXED_INCOME: 0.2 },
    };
    const out = normalizeDecompositions(d, true);
    expect(out.ROUND.US_LARGE_CAP).toBeCloseTo(0.6, 12);
    expect(out.GAP).toEqual({ US_LARGE_CAP: 0.6, FIXED_INCOME: 0.2 });
    // Without the option (the engine), both are scaled.
    expect(normalizeDecompositions(d).GAP.US_LARGE_CAP).toBeCloseTo(0.75, 12);
  });
});

describe('splitMixedParentTargets (issue #320)', () => {
  it('moves a parent target into its children when a child is also targeted', () => {
    const out: Record<string, number> = splitMixedParentTargets({ FIXED_INCOME: 0.2, MUNI_BOND: 0.1, US_LARGE_CAP: 0.7 });
    expect(out.FIXED_INCOME).toBe(0);
    expect(out.MUNI_BOND).toBeCloseTo(0.14, 10);
    expect(out.US_TREASURY).toBeCloseTo(0.07, 10);
    expect(out.US_CORP_BOND).toBeCloseTo(0.05, 10);
    expect(out.TIPS).toBeCloseTo(0.02, 10);
    expect(out.INTL_BOND).toBeCloseTo(0.02, 10);
    expect(out.US_LARGE_CAP).toBe(0.7);
    const fi = ['FIXED_INCOME', 'US_TREASURY', 'US_CORP_BOND', 'MUNI_BOND', 'TIPS', 'INTL_BOND']
      .reduce((s, k) => s + (out[k] ?? 0), 0);
    expect(fi).toBeCloseTo(0.3, 12);
  });

  it('returns the same object for parent-only or child-only targets', () => {
    const parentOnly = { FIXED_INCOME: 0.4, US_LARGE_CAP: 0.6 };
    const childOnly = { MUNI_BOND: 0.4, US_LARGE_CAP: 0.6 };
    expect(splitMixedParentTargets(parentOnly)).toBe(parentOnly);
    expect(splitMixedParentTargets(childOnly)).toBe(childOnly);
  });
});
