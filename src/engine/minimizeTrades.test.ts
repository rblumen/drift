import { describe, it, expect } from 'vitest';
import type { Account, Position, AssetClass, Strategy } from './types';
import { ALL_ASSET_CLASSES } from './types';
import { DEFAULT_STRATEGY } from './strategy';
import { rebalance } from './rebalance';
import { zeroByClass } from './utils';

// â”€â”€â”€ helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

function tradeFor(
  trades: ReturnType<typeof rebalance>['trades'],
  accountId: string,
  assetClass: AssetClass,
) {
  return trades.find(t => t.accountId === accountId && t.assetClass === assetClass);
}

function accountSum(trades: ReturnType<typeof rebalance>['trades'], accountId: string) {
  return trades.filter(t => t.accountId === accountId).reduce((s, t) => s + t.deltaUsd, 0);
}

// Within $1 â€” rounding from proportional splits; anything tighter is noise.
const near = (a: number, b: number, tol = 1) => Math.abs(a - b) <= tol;

// Zero-fill spread for target fixtures: `targets: { ...ZERO_TARGETS, X: 0.6 }`
// satisfies the complete Record<AssetClass, number> type while letting each
// fixture state only the classes it cares about. Runtime-identical to the old
// partial literals (the engine normalizes missing targets to 0 anyway).
const ZERO_TARGETS = zeroByClass();

// â”€â”€â”€ shared fixtures â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const NO_POSITIONS: Position[] = [];

describe('Goal 10: trade-count minimization â€” drop marginal trades (backlog #16)', () => {
  // â”€â”€ small-account pair collapses when both classes stay within tolerance â”€â”€â”€
  //
  // Portfolio:
  //   A1 (TAX_ADVANTAGED, $900k): LC $780k, FI $120k
  //   A2 (TAX_ADVANTAGED, $100k): LC $80k,  FI $20k
  //   Household $1M. Target: LC 70%, FI 30%. toleranceAbs = 5%.
  //
  // Trades before minimization:
  //   A1: sell LC $100k, buy FI $100k        (needed â€” 8% drift)
  //   A2: sell LC $10k,  buy FI $10k         (marginal)
  //
  // Dropping A2 buy FI (+$10k) â†’ projected FI = 31% (within 5% of 30%).
  //   Compensation: shrink A2 sell LC from -$10k to $0 â†’ projected LC = 69% (within 5%).
  // Both checks pass â†’ both A2 trades are eliminated.

  const A1A2_ACCOUNTS: Account[] = [
    { id: 'a1', name: 'A1', institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
    { id: 'a2', name: 'A2', institution: 'Fidelity', type: 'ROTH_IRA'        },
  ];
  const A1A2_POSITIONS: Position[] = [
    { accountId: 'a1', ticker: 'FXAIX', marketValue: 780_000 },  // US_LARGE_CAP
    { accountId: 'a1', ticker: 'MUNY',  marketValue: 120_000 },  // FIXED_INCOME
    { accountId: 'a2', ticker: 'FXAIX', marketValue:  80_000 },  // US_LARGE_CAP
    { accountId: 'a2', ticker: 'MUNY',  marketValue:  20_000 },  // FIXED_INCOME
  ];
  const LC70_FI30_STRATEGY = {
    ...DEFAULT_STRATEGY,
    targets: { ...ZERO_TARGETS,
      US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.7, US_MID_CAP: 0, US_SMALL_CAP: 0,
      DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.3, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
    },
    toleranceAbs: 0.05,  // 5% band â€” both A2 trades end up within it after compensation
    minTradeUsd: 0,
  };

  it('A2 trades are eliminated when both classes stay within 5% tolerance', () => {
    const r = rebalance(A1A2_ACCOUNTS, A1A2_POSITIONS, LC70_FI30_STRATEGY);
    // A2's small trades should be gone.
    expect(r.trades.filter(t => t.accountId === 'a2')).toHaveLength(0);
  });

  it('A1 trades survive (large correction still required)', () => {
    const r = rebalance(A1A2_ACCOUNTS, A1A2_POSITIONS, LC70_FI30_STRATEGY);
    expect(tradeFor(r.trades, 'a1', 'US_LARGE_CAP')).toBeDefined();
    expect(tradeFor(r.trades, 'a1', 'FIXED_INCOME')).toBeDefined();
  });

  it('projected weights stay within toleranceAbs after minimization', () => {
    const r = rebalance(A1A2_ACCOUNTS, A1A2_POSITIONS, LC70_FI30_STRATEGY);
    expect(Math.abs(r.projectedWeights.US_LARGE_CAP - 0.7)).toBeLessThanOrEqual(0.05 + 0.001);
    expect(Math.abs(r.projectedWeights.FIXED_INCOME  - 0.3)).toBeLessThanOrEqual(0.05 + 0.001);
  });

  it('per-account net = 0 after minimization (no new cash)', () => {
    const r = rebalance(A1A2_ACCOUNTS, A1A2_POSITIONS, LC70_FI30_STRATEGY);
    expect(near(accountSum(r.trades, 'a1'), 0, 1)).toBe(true);
    expect(near(accountSum(r.trades, 'a2'), 0, 1)).toBe(true);
  });

  // â”€â”€ zero-tolerance disables minimization â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // With toleranceAbs = 0 every trade is needed to hit exact targets.
  it('does NOT drop trades when toleranceAbs = 0', () => {
    const strictStrategy = { ...LC70_FI30_STRATEGY, toleranceAbs: 0 };
    const r = rebalance(A1A2_ACCOUNTS, A1A2_POSITIONS, strictStrategy);
    // Both accounts should still have trades (A2 has $10k drift that must be corrected).
    expect(r.trades.filter(t => t.accountId === 'a2').length).toBeGreaterThan(0);
  });

  // â”€â”€ trade too large to drop stays â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // If dropping a trade would push projected weight beyond toleranceAbs, it must
  // be kept regardless of its size.
  it('does NOT drop A1 trades â€” removal would breach tolerance', () => {
    const r = rebalance(A1A2_ACCOUNTS, A1A2_POSITIONS, LC70_FI30_STRATEGY);
    // A1 has $100k sell of LC ($780kâ†’$700k target). Without it, LC projected â‰ˆ 78%,
    // which is 8% away from the 70% target â€” outside the 5% band.
    const a1LcSell = tradeFor(r.trades, 'a1', 'US_LARGE_CAP');
    expect(a1LcSell).toBeDefined();
    expect(Math.abs(a1LcSell!.deltaUsd)).toBeGreaterThan(50_000);
  });

  // â”€â”€ no compensating trade â†’ cannot drop â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // When all trades in an account have the same sign (pure contribution deployment),
  // there is nothing to compensate with so no trade can be dropped.
  it('does not drop trades when the account has no opposite-sign partner', () => {
    // Greenfield: all trades are buys (deploying newCash).  Nothing can be dropped.
    const accounts: Account[] = [
      { id: 'ira',  name: 'IRA',  institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 800_000 },
      { id: 'tiny', name: 'Tiny', institution: 'Fidelity', type: 'ROTH_IRA',         newCash:  10_000 },
    ];
    const r = rebalance(accounts, NO_POSITIONS, { ...LC70_FI30_STRATEGY, toleranceAbs: 0.05 });
    // Tiny account still receives at least one trade (its newCash must go somewhere).
    expect(r.trades.filter(t => t.accountId === 'tiny').length).toBeGreaterThan(0);
    // All account nets equal newCash (no dropped-trade imbalance).
    expect(near(accountSum(r.trades, 'ira'),  800_000, 10)).toBe(true);
    expect(near(accountSum(r.trades, 'tiny'),  10_000, 10)).toBe(true);
  });
});

// â”€â”€â”€ post-trade accuracy â€” stress scenarios â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// These tests verify the end-to-end invariant: projectedWeights for every
// out-of-tolerance class must land within toleranceAbs of the target after trades,
// and the PROJECTED_OFF_TARGET flag must fire whenever a hard constraint prevents
// that.  They complement the unit tests above by exercising full pipelines
// (placement â†’ trades â†’ minimization â†’ Step 11 validation) under varied stress.

// ─── Goal 10 / issue #42: rebalance target band tighter than the trigger ──────
//
// The trigger band (toleranceAbs / toleranceRel) decides WHETHER a class has
// drifted enough to rebalance. rebalanceTargetFraction decides HOW CLOSE to ideal
// it lands once it does — the trade-count-minimization pass (step 8.6) may only
// drop a corrective trade if the class still sits within the tighter target band.
//
// Fixture: household $150k across a taxable + a traditional IRA. US_LARGE_CAP is
// 25k underweight and EMERGING_INTL is 25k overweight (each drifts 16.7pp, well
// past the 5pp trigger); FIXED_INCOME (held as munis) is exactly on target. The
// full correction is a 25k LARGE-for-EM swap: 20k fits in the IRA (tax-preferred)
// and 5k spills to the taxable account. Whether the engine keeps that small
// taxable spill is what the target band controls.
describe('Goal 10 / issue #42: rebalance lands within the target band, not the trigger edge', () => {
  const ACCTS: Account[] = [
    { id: 'tax', name: 'Taxable',         institution: 'Schwab',   type: 'TAXABLE' },
    { id: 'ira', name: 'Traditional IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
  ];
  const HOLDINGS: Position[] = [
    { accountId: 'tax', ticker: 'VOO', marketValue: 20_000 },
    { accountId: 'tax', ticker: 'VWO', marketValue: 35_000 },
    { accountId: 'tax', ticker: 'MUB', marketValue: 45_000 },
    { accountId: 'ira', ticker: 'VOO', marketValue: 30_000 },
    { accountId: 'ira', ticker: 'VWO', marketValue: 20_000 },
  ];
  // toleranceRel = 1.0 so the 5pp absolute band always wins (keeps the math about
  // the absolute band, not the relative one). targets sum to 1.0.
  const STRAT = (rebalanceTargetFraction?: number): Strategy => ({
    targets: Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, 0])) as Record<AssetClass, number>,
    placement: {
      US_LARGE_CAP: ['TAX_ADVANTAGED', 'TAXABLE'],
      EMERGING_INTL: ['TAX_ADVANTAGED', 'TAXABLE'],
      FIXED_INCOME: ['TAXABLE'],
    } as Strategy['placement'],
    toleranceAbs: 0.05,
    toleranceRel: 1.0,
    minTradeUsd: 100,
    ...(rebalanceTargetFraction !== undefined ? { rebalanceTargetFraction } : {}),
  });
  const withTargets = (s: Strategy): Strategy => ({
    ...s,
    targets: { ...s.targets, US_LARGE_CAP: 0.5, EMERGING_INTL: 0.2, FIXED_INCOME: 0.3 },
  });

  it('default (half band): drives US_LARGE_CAP / EMERGING_INTL exactly to target, keeping the small taxable spill', () => {
    const r = rebalance(ACCTS, HOLDINGS, withTargets(STRAT()));
    // Both out-of-tolerance classes land on target (0pp drift), not at the edge.
    expect(near(r.projectedWeights.US_LARGE_CAP * 150_000, 75_000)).toBe(true);
    expect(near(r.projectedWeights.EMERGING_INTL * 150_000, 30_000)).toBe(true);
    // The 5k taxable swap is retained (not consolidated away).
    expect(near(tradeFor(r.trades, 'tax', 'US_LARGE_CAP')?.deltaUsd ?? 0, 5_000)).toBe(true);
    expect(near(tradeFor(r.trades, 'tax', 'EMERGING_INTL')?.deltaUsd ?? 0, -5_000)).toBe(true);
    // Per-account net is balance-preserving (no new cash).
    expect(near(accountSum(r.trades, 'tax'), 0)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'), 0)).toBe(true);
  });

  it('fraction = 1.0 reproduces pre-#42 behavior: consolidation drops the spill, leaving 3.33pp drift', () => {
    const r = rebalance(ACCTS, HOLDINGS, withTargets(STRAT(1.0)));
    // Only the IRA leg survives; the taxable spill is consolidated away because
    // the resulting 3.33pp drift is still within the 5pp trigger band.
    expect(tradeFor(r.trades, 'tax', 'US_LARGE_CAP')).toBeUndefined();
    expect(near(r.projectedWeights.US_LARGE_CAP * 150_000, 70_000)).toBe(true); // 46.67%
    expect(near(r.projectedWeights.EMERGING_INTL * 150_000, 35_000)).toBe(true); // 23.33%
    // Drift exceeds the half band (2.5pp) but stays inside the trigger band (5pp).
    expect(Math.abs(r.projectedWeights.US_LARGE_CAP - 0.5)).toBeGreaterThan(0.025);
    expect(Math.abs(r.projectedWeights.US_LARGE_CAP - 0.5)).toBeLessThan(0.05);
  });

  it('tighter fraction keeps a result at least as close to target as a looser one', () => {
    const dev = (frac: number) => {
      const r = rebalance(ACCTS, HOLDINGS, withTargets(STRAT(frac)));
      return Math.abs(r.projectedWeights.US_LARGE_CAP - 0.5);
    };
    expect(dev(0.5)).toBeLessThanOrEqual(dev(1.0));
  });
});
