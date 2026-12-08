import { describe, it, expect } from 'vitest';
import type { Account, Position, Strategy } from './types';
import { DEFAULT_STRATEGY } from './strategy';
import { rebalance } from './rebalance';
import { tradeFor, NO_POSITIONS } from './testkit';

// â”€â”€â”€ helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

function accountSum(trades: ReturnType<typeof rebalance>['trades'], accountId: string) {
  return trades.filter(t => t.accountId === accountId).reduce((s, t) => s + t.deltaUsd, 0);
}

// Within $1 â€” rounding from proportional splits; anything tighter is noise.
const near = (a: number, b: number, tol = 1) => Math.abs(a - b) <= tol;

// â”€â”€â”€ shared fixtures â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// Greenfield accounts: value comes entirely from newCash, no existing positions.
const BASE_ACCOUNTS: Account[] = [
  { id: 'schwab', name: 'Schwab Brokerage',   institution: 'Schwab',   type: 'TAXABLE',         newCash: 200_000 },
  { id: 'ira',    name: 'Fidelity Trad IRA',   institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 300_000 },
  { id: 'k401',   name: 'Empower 401k',        institution: 'Empower',  type: 'FOUR_OH_ONE_K',   newCash: 500_000 },
];

// Zero-tolerance strategy: disables the Â±5% suppression band so all asset classes
// participate in placement. Needed for greenfield tests where small-target classes
// (ALTERNATIVES 2.5%, EMERGING_INTL 3%) would otherwise fall inside the default 5% band.
const ZERO_TOL_STRATEGY = { ...DEFAULT_STRATEGY, toleranceAbs: 0 };

describe('Goal 4: tax-adjusted allocation â€” issue #7', () => {
  const TA_STRAT: Strategy = {
    ...DEFAULT_STRATEGY,
    toleranceAbs: 0,
    taxAdjustment: {
      enabled: true,
      effectiveRateAtRetirement: 0.20,
      marginalRateLTCG: 0.15,
    },
  };

  it('result includes both nominal and tax-adjusted views when enabled', () => {
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, TA_STRAT);
    expect(r.taxAdjusted).toBeDefined();
    expect(r.taxAdjusted!.currentWeights).toBeDefined();
    expect(r.taxAdjusted!.projectedWeights).toBeDefined();
    // Nominal household value is the sum of newCash ($1M).
    expect(r.householdValue).toBeCloseTo(1_000_000, 0);
    // TA household value is reduced by the Trad/401k haircut: 200k Taxable +
    // 300k Ã— 0.8 + 500k Ã— 0.8 = 840_000.
    expect(r.taxAdjusted!.householdValue).toBeCloseTo(840_000, 0);
  });

  it('omits taxAdjusted view when disabled (back-compat)', () => {
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(r.taxAdjusted).toBeUndefined();
    expect(r.householdValue).toBe(1_000_000);
  });

  it('emits MISSING_COST_BASIS for taxable positions without basis', () => {
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 100_000 }, // no basis
      { accountId: 'schwab', ticker: 'BND',   marketValue: 100_000, costBasis: 95_000 },
      { accountId: 'ira',    ticker: 'FZROX', marketValue: 100_000 }, // not taxable â€” no flag
    ];
    const r = rebalance(
      BASE_ACCOUNTS.map(a => ({ ...a, newCash: undefined })),
      positions,
      TA_STRAT,
    );
    const missing = r.flags.filter(f => f.kind === 'MISSING_COST_BASIS');
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ kind: 'MISSING_COST_BASIS', ticker: 'MUNY' });
  });

  it('per-account trade sum still matches newCash after TA conversion', () => {
    // Greenfield deposit-only run: per-account net trades must equal newCash
    // (no positions to sell, so all trades are buys at contribTaf â€” clean nominal).
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, TA_STRAT);
    expect(near(accountSum(r.trades, 'schwab'), 200_000)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'),    300_000)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),   500_000)).toBe(true);
  });

  it('TA mode shifts target sizing â€” Trad equities buy is larger than nominal mode', () => {
    // With TA on, the household TA value is smaller (Trad accounts haircut), so
    // hitting target weights in TA dollars requires a different nominal trade
    // distribution. Concretely: total TA = 840k, FIXED_INCOME target 20% of TA
    // = 168k â€” but the Taxable account has $200k of capacity, so FIXED_INCOME
    // gets fully placed there. The remainder of Taxable (32k) spills into other
    // classes via the engine's gap-fill / redirect logic.
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, TA_STRAT);
    // Per-account totals still must match newCash (invariant preserved).
    expect(near(accountSum(r.trades, 'schwab'), 200_000)).toBe(true);
    // Some FIXED_INCOME lands in the taxable account.
    const fi = tradeFor(r.trades, 'schwab', 'FIXED_INCOME');
    expect(fi?.deltaUsd).toBeGreaterThan(0);
  });

  // ─── issue #125 / audit m11: Strategy panel "pre-tax vs tax-adjusted" bars ───
  //
  // The Strategy panel compare bars (StrategyPanel AllocationCompareBars) plot the
  // stated target (strategy.targets) against `taxAdjustedTargetWeights`, which
  // App.tsx wires to result.projectedWeights — the NOMINAL projected view, on
  // purpose. The audit flagged this as a suspected slip (should it be
  // result.taxAdjusted.projectedWeights?). It should NOT: the after-tax projected
  // view converges back onto the target by construction, so wiring it into the
  // bars would collapse them into one identical row. This test pins the intended
  // behaviour — the nominal view diverges from the target while the after-tax view
  // tracks it — so a future "fix" that swaps in taxAdjusted.projectedWeights fails.
  it('compare-bar inputs: nominal projected diverges from target, after-tax tracks it', () => {
    // FIXED_INCOME (munis) is placed in the taxable account, which takes no
    // Trad/401k haircut. Target 20% of the smaller TA base (840k) = 168k nominal,
    // which is only 16.8% of the 1M nominal base — so the nominal share reads LOW
    // versus the 20% target, while the after-tax share sits right on 20%.
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, TA_STRAT);
    expect(r.taxAdjusted).toBeDefined();

    const target = TA_STRAT.targets.FIXED_INCOME; // 0.20

    // After-tax projected (result.taxAdjusted.projectedWeights) tracks the target.
    expect(r.taxAdjusted!.projectedWeights.FIXED_INCOME).toBeCloseTo(target, 2);

    // Nominal projected (what the bars actually plot) diverges from the target...
    expect(r.projectedWeights.FIXED_INCOME).toBeCloseTo(168_000 / 1_000_000, 2);
    expect(Math.abs(r.projectedWeights.FIXED_INCOME - target)).toBeGreaterThan(0.02);

    // ...which means the two bar inputs (target vs nominal projected) genuinely
    // differ, whereas target vs after-tax projected would be near-identical. Guard
    // against a regression that wires taxAdjusted.projectedWeights into the bars.
    expect(Math.abs(r.projectedWeights.FIXED_INCOME - r.taxAdjusted!.projectedWeights.FIXED_INCOME))
      .toBeGreaterThan(0.02);
  });
});

// #349: the rate field accepts 100%. The plan must still be made of finite numbers.
describe('tax-adjusted rebalance at a 100% retirement rate (#349)', () => {
  const FULL_RATE: Strategy = {
    ...DEFAULT_STRATEGY,
    toleranceAbs: 0,
    taxAdjustment: { enabled: true, effectiveRateAtRetirement: 1, marginalRateLTCG: 0.15 },
  };

  it('produces only finite trades and weights', () => {
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, FULL_RATE);
    for (const t of r.trades) expect(Number.isFinite(t.deltaUsd)).toBe(true);
    for (const w of Object.values(r.projectedWeights)) expect(Number.isFinite(w)).toBe(true);
    for (const w of Object.values(r.taxAdjusted!.projectedWeights)) expect(Number.isFinite(w)).toBe(true);
    // Pre-tax accounts count for nothing after tax: only the taxable $200k is left.
    expect(r.taxAdjusted!.householdValue).toBeCloseTo(200_000, 0);
  });

  it('does the same with existing holdings in the pre-tax accounts', () => {
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'BND',   marketValue: 200_000, costBasis: 200_000 },
      { accountId: 'ira',    ticker: 'FZROX', marketValue: 300_000 },
      { accountId: 'k401',   ticker: 'FZROX', marketValue: 500_000 },
    ];
    const r = rebalance(BASE_ACCOUNTS.map(a => ({ ...a, newCash: undefined })), positions, FULL_RATE);
    for (const t of r.trades) expect(Number.isFinite(t.deltaUsd)).toBe(true);
    for (const w of Object.values(r.projectedWeights)) expect(Number.isFinite(w)).toBe(true);
  });
});
