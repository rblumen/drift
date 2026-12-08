import { describe, it, expect } from 'vitest';
import type { Account, Position, AssetClass, PlacementTarget, Strategy } from './types';
import { ALL_ASSET_CLASSES } from './types';
import { rebalance } from './rebalance';
import { resolveTradeVehicles } from './resolve';
import { makeClassifier } from './classify';
import { zeroByClass } from './utils';
import { DEFAULT_STRATEGY } from './strategy';

// â”€â”€â”€ helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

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

// Placement fill that mirrors the engine's own fallback for a class missing
// from strategy.placement (['TAX_ADVANTAGED', 'TAXABLE']), so a fixture can
// state only the classes it cares about without changing engine behavior.
function fillPlacement(
  overrides: Partial<Record<AssetClass, PlacementTarget[]>>,
): Record<AssetClass, PlacementTarget[]> {
  const base = Object.fromEntries(
    ALL_ASSET_CLASSES.map(ac => [ac, ['TAX_ADVANTAGED', 'TAXABLE'] as PlacementTarget[]]),
  ) as Record<AssetClass, PlacementTarget[]>;
  return { ...base, ...overrides };
}

describe('Goal 4: blended-fund sells â€” issue #40', () => {
  // 60% US large cap, 30% INTL developed, 10% fixed income.
  const TDF_DECOMP = {
    US_LARGE_CAP:   0.60,
    DEVELOPED_INTL: 0.30,
    FIXED_INCOME:   0.10,
  };
  const TDF: Record<string, typeof TDF_DECOMP> = { FDKLX: TDF_DECOMP };

  // No-frills strategy: only large-cap, INTL, and FI. No targets to over-spec.
  const SIMPLE_STRAT: Strategy = {
    ...DEFAULT_STRATEGY,
    targets: { ...ZERO_TARGETS,
      US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.60, US_MID_CAP: 0, US_SMALL_CAP: 0,
      DEVELOPED_INTL:  0.30, EMERGING_INTL: 0,
      FIXED_INCOME:    0.10, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
    },
    placement: fillPlacement({
      FIXED_INCOME:    ['TAXABLE'],
      ALTERNATIVES:    ['TAX_ADVANTAGED'],
      CASH:            ['TAXABLE', 'TAX_ADVANTAGED'],
    }),
    toleranceAbs: 0,
    minTradeUsd:  0,
  };

  describe('drawdown â€” TDF-only 401k funds an RMD', () => {
    // A 401k holding only FDKLX. An RMD is due. The engine must sell FDKLX
    // proportionally to raise the cash â€” pre-#40 this was impossible because
    // decomposed funds were excluded from sellable.
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K', rmdDueUsd: 10_000 },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 100_000 },
    ];

    it('raises the RMD via a proportional sale of the blended fund', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      expect(near(r.withdrawalByAccount['k401'] ?? 0, 10_000, 200)).toBe(true);
      expect(near(accountSum(r.trades, 'k401'), -10_000, 200)).toBe(true);
    });

    it('emits sells across every sub-class of the fund, all forced to its ticker', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      const sells = r.trades.filter(t => t.accountId === 'k401' && t.deltaUsd < 0);
      const subClasses = new Set(sells.map(t => t.assetClass));
      expect(subClasses.has('US_LARGE_CAP')).toBe(true);
      expect(subClasses.has('DEVELOPED_INTL')).toBe(true);
      expect(subClasses.has('FIXED_INCOME')).toBe(true);
      // Every sell ought to be pinned to the blended fund.
      for (const s of sells) expect(s.forceTicker).toBe('FDKLX');
    });

    it('per-sub-class sell amounts respect the 60/30/10 composition', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      const usSell = r.trades
        .filter(t => t.accountId === 'k401' && t.assetClass === 'US_LARGE_CAP' && t.deltaUsd < 0)
        .reduce((s, t) => s + -t.deltaUsd, 0);
      const intlSell = r.trades
        .filter(t => t.accountId === 'k401' && t.assetClass === 'DEVELOPED_INTL' && t.deltaUsd < 0)
        .reduce((s, t) => s + -t.deltaUsd, 0);
      const fiSell = r.trades
        .filter(t => t.accountId === 'k401' && t.assetClass === 'FIXED_INCOME' && t.deltaUsd < 0)
        .reduce((s, t) => s + -t.deltaUsd, 0);
      const total = usSell + intlSell + fiSell;
      expect(usSell / total).toBeCloseTo(0.60, 2);
      expect(intlSell / total).toBeCloseTo(0.30, 2);
      expect(fiSell / total).toBeCloseTo(0.10, 2);
    });
  });

  describe('drift within tolerance â€” blended fund untouched', () => {
    // Household is already at target (FDKLX's 60/30/10 split lines up exactly
    // with the strategy). No drift, no trades, no fund disturbance â€” the
    // tolerance band naturally protects the fund when there's nothing to fix.
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K' },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 100_000 },
    ];
    const STRAT_WITH_TOL: Strategy = { ...SIMPLE_STRAT, toleranceAbs: 0.05 };

    it('does not touch the fund when drift is within tolerance', () => {
      const r = rebalance(accts, positions, STRAT_WITH_TOL, {}, TDF, 0, 0);
      expect(r.trades.filter(t => t.forceTicker === 'FDKLX')).toHaveLength(0);
      expect(r.flags.some(f => f.kind === 'BLENDED_FUND_OVERSELL')).toBe(false);
    });
  });

  describe('large drift â€” engine sells the fund to fix the allocation', () => {
    // 401k holds only FDKLX (60/30/10) but the strategy targets 80/15/5 â€” the
    // user's TDF doesn't fit. The only path to the target is to sell the fund
    // and reallocate. Without #40 the engine silently refused; now it acts.
    // (The 401k menu carries non-blended tickers so the engine can route the
    // compensating sub-class buys.)
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K',
        availableTickers: ['FDKLX', 'FXAIX', 'VXUS', 'BND'] },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 100_000 },
    ];
    const AGGRESSIVE: Strategy = {
      ...SIMPLE_STRAT,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.80, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL:  0.15, EMERGING_INTL: 0,
        FIXED_INCOME:    0.05, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
      toleranceAbs: 0.05,
    };

    it('emits forced sells against the blended fund when drift exceeds tolerance', () => {
      const r = rebalance(accts, positions, AGGRESSIVE, {}, TDF, 0, 0);
      const fundSells = r.trades.filter(t => t.forceTicker === 'FDKLX' && t.deltaUsd < 0);
      expect(fundSells.length).toBeGreaterThan(0);
    });

    it('per-account net delta remains zero (Principle #3) â€” compensating buys balance', () => {
      const r = rebalance(accts, positions, AGGRESSIVE, {}, TDF, 0, 0);
      expect(near(accountSum(r.trades, 'k401'), 0, 5)).toBe(true);
    });

    // Moved here from 'drawdown over-sell with in-place compensation' (#303): that
    // fixture only over-sold because the fund's own bond slice was wrongly treated
    // as unholdable. Here the over-sell is real: halving the fund to trim
    // developed intl and bonds also sells large cap the household wants more of.
    it('pairs every FDKLX-forced over-sell with a compensating buy', () => {
      const r = rebalance(accts, positions, AGGRESSIVE, {}, TDF, 0, 0);
      const sellFromFund = r.trades
        .filter(t => t.assetClass === 'US_LARGE_CAP' && t.forceTicker === 'FDKLX')
        .reduce((s, t) => s + -t.deltaUsd, 0);
      const compensatingBuy = r.trades
        .filter(t => t.assetClass === 'US_LARGE_CAP' && (t.excludeTickers ?? []).includes('FDKLX'))
        .reduce((s, t) => s + t.deltaUsd, 0);
      expect(sellFromFund).toBeGreaterThan(0);
      expect(near(compensatingBuy, sellFromFund, 5)).toBe(true);
    });
  });

  describe('drawdown over-sell with in-place compensation', () => {
    // 401k holds FDKLX plus FXAIX as a non-blended FI offset isn't possible
    // (no MUNY here) â€” the FI sub-class can only be raised by selling FDKLX.
    // availableTickers includes FXAIX/VXUS so the equity/INTL over-sells get
    // compensated in-place by buys against those tickers.
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K',
        rmdDueUsd: 2_000,
        availableTickers: ['FDKLX', 'FXAIX', 'VXUS'] },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 100_000 },
    ];

    it('preserves per-account net trade delta = newCash âˆ’ withdrawal (Principle #3)', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      // expected net per account = -RMD = -$2k
      expect(near(accountSum(r.trades, 'k401'), -2_000, 5)).toBe(true);
    });

    // #303: FDKLX is on the fund menu, so the 401k can hold every class in it,
    // bonds included. This test used to assert over-sell/buy-back pairing: with
    // the bond slice wrongly treated as unholdable, the RMD sold 90% of the fund
    // (large cap -54,120 / developed -27,060 / bonds -9,020) and bought most of it
    // back, landing at 66/33/1. The RMD is now a proportional 2% sale that keeps
    // the account on target. Pairing coverage moved to the drift-triggered
    // describe above.
    it('raises the RMD with a proportional fund sale, with no over-sell or buy-back (#303)', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      const fundSell = (ac: AssetClass) => r.trades
        .filter(t => t.assetClass === ac && t.forceTicker === 'FDKLX')
        .reduce((s, t) => s + t.deltaUsd, 0);
      expect(near(fundSell('US_LARGE_CAP'), -1_200, 5)).toBe(true);
      expect(near(fundSell('DEVELOPED_INTL'), -600, 5)).toBe(true);
      expect(near(fundSell('FIXED_INCOME'), -200, 5)).toBe(true);
      expect(r.trades.some(t => t.deltaUsd > 0.01)).toBe(false);
      expect(r.projectedWeights.FIXED_INCOME).toBeCloseTo(0.10, 4);
    });

    it('does not emit BLENDED_FUND_OVERSELL when compensation succeeds', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      expect(r.flags.some(f => f.kind === 'BLENDED_FUND_OVERSELL')).toBe(false);
    });
  });

  describe('drawdown over-sell without compensation path â€” netted, not stranded (#301)', () => {
    // 401k holds FDKLX (60/30/10) plus a standalone FXAIX (US_LARGE_CAP) lot.
    // The mixed-position composition skews the engine's per-class sell demand
    // away from the fund's composition: most of the US_LC over-target sits in
    // FXAIX, so when the RMD-driven FDKLX sale happens, INTL and FI get
    // over-sold relative to the engine's intent. The 401k menu restricts to
    // FDKLX only (allowedAssetClasses limits effectiveAllowed), so no
    // non-blended ticker exists to compensate the over-sells.
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K',
        rmdDueUsd: 2_000,
        allowedAssetClasses: [] },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 100_000 },
      { accountId: 'k401', ticker: 'FXAIX', marketValue:  20_000 },
    ];

    // #301: this test used to expect BLENDED_FUND_OVERSELL, with the 401k's
    // trades netting to -$3,000 against a -$2,000 RMD: the uncompensated
    // large-cap over-sell was left as phantom cash. The fund's large-cap slice now
    // replaces part of the account's own planned FXAIX sale instead of adding to
    // it, so nothing is over-sold and the account raises exactly the RMD.
    it('nets a non-rebuyable over-sell against the planned sell, no BLENDED_FUND_OVERSELL (#301)', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      expect(r.flags.some(f => f.kind === 'BLENDED_FUND_OVERSELL')).toBe(false);
      expect(near(accountSum(r.trades, 'k401'), -2_000, 5)).toBe(true);
      const fundLcSell = r.trades
        .filter(t => t.assetClass === 'US_LARGE_CAP' && t.forceTicker === 'FDKLX')
        .reduce((s, t) => s + t.deltaUsd, 0);
      const plainLcSell = r.trades
        .filter(t => t.assetClass === 'US_LARGE_CAP' && !t.forceTicker)
        .reduce((s, t) => s + t.deltaUsd, 0);
      expect(fundLcSell).toBeLessThan(0);
      // Together they equal the engine's planned large-cap sale; no buy-back exists.
      expect(r.trades.some(t => t.deltaUsd > 0)).toBe(false);
      expect(near(fundLcSell + plainLcSell, -1_333.33, 5)).toBe(true);
      expect(r.flags.some(f => f.kind === 'ENGINE_CHECK_FAILED')).toBe(false);
    });
  });

  describe('locked blended fund stays frozen even in drawdown', () => {
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K', rmdDueUsd: 5_000 },
      { id: 'schwab', name: 'Schwab', institution: 'Schwab', type: 'TAXABLE' },
    ];
    const positions: Position[] = [
      { accountId: 'k401',   ticker: 'FDKLX', marketValue: 100_000, locked: true },
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 50_000 },
    ];

    it('locked blended fund is never sold, even for an RMD', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      const fundTrades = r.trades.filter(t => t.accountId === 'k401' && t.forceTicker === 'FDKLX');
      expect(fundTrades).toHaveLength(0);
    });
  });

  describe('BLENDED_FUND_SOLD disclosure', () => {
    // Whenever the engine touches a blended fund, it surfaces a one-per-fund
    // informational flag carrying the total fund-level sale amount, so the
    // user sees the position was disturbed. (Composite buys — issue #49 —
    // replenish a still-fitting fund on later rebalances.)
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K',
        availableTickers: ['FDKLX', 'FXAIX', 'VXUS', 'BND'] },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 100_000 },
    ];
    const AGGRESSIVE: Strategy = {
      ...SIMPLE_STRAT,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.80, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL:  0.15, EMERGING_INTL: 0,
        FIXED_INCOME:    0.05, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
      toleranceAbs: 0.05,
    };

    it('emits exactly one BLENDED_FUND_SOLD flag per touched fund', () => {
      const r = rebalance(accts, positions, AGGRESSIVE, {}, TDF, 0, 0);
      const sold = r.flags.filter(f => f.kind === 'BLENDED_FUND_SOLD');
      expect(sold).toHaveLength(1);
      expect(sold[0].kind === 'BLENDED_FUND_SOLD' && sold[0].ticker).toBe('FDKLX');
      expect(sold[0].kind === 'BLENDED_FUND_SOLD' && sold[0].accountId).toBe('k401');
      expect(sold[0].kind === 'BLENDED_FUND_SOLD' && sold[0].amountUsd).toBeGreaterThan(0);
    });

    it('does not emit BLENDED_FUND_SOLD when the fund is untouched', () => {
      const STRAT_WITH_TOL: Strategy = { ...SIMPLE_STRAT, toleranceAbs: 0.05 };
      const onTargetAccts: Account[] = [{ id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K' }];
      const r = rebalance(onTargetAccts, positions, STRAT_WITH_TOL, {}, TDF, 0, 0);
      expect(r.flags.some(f => f.kind === 'BLENDED_FUND_SOLD')).toBe(false);
    });
  });

  describe('blended fund in taxable â€” TAXABLE_SALE flags per sub-class', () => {
    const accts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab', type: 'TAXABLE', rmdDueUsd: 0 },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'FDKLX', marketValue: 100_000 },
    ];

    it('emits TAXABLE_SALE per sub-class with proportional amounts', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 5_000);
      const ts = r.flags.filter(f => f.kind === 'TAXABLE_SALE');
      const subClasses = new Set(ts.map(f => f.kind === 'TAXABLE_SALE' ? f.assetClass : null));
      expect(subClasses.has('US_LARGE_CAP')).toBe(true);
      expect(subClasses.has('DEVELOPED_INTL')).toBe(true);
      expect(subClasses.has('FIXED_INCOME')).toBe(true);
    });
  });
});

// â”€â”€â”€ tax-adjusted allocation (issue #7) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// ─── Issue #49: composite buys — Step 8.8 ────────────────────────────────────
//
// The buy-side mirror of Step 8.7. When an account's per-class buys point in
// the direction of a blended fund the account ALREADY HOLDS (composition
// known), one purchase of the fund replaces several individual buys. Only held
// funds are candidates — the engine never assumes outside knowledge of an
// account's fund menu. Substitutions are spend-neutral, must collapse at least
// two buy legs, and every perturbed class must stay within the Step 8.6 target
// band (or move toward target, or deviate by less than minTradeUsd).

describe('Goal 4: composite buys — issue #49', () => {
  // 60% US large cap, 30% INTL developed, 10% fixed income.
  const TDF_DECOMP = {
    US_LARGE_CAP:   0.60,
    DEVELOPED_INTL: 0.30,
    FIXED_INCOME:   0.10,
  };
  const TDF = { FDKLX: TDF_DECOMP };

  const SIMPLE_STRAT: Strategy = {
    ...DEFAULT_STRATEGY,
    targets: { ...ZERO_TARGETS,
      US_LARGE_CAP: 0.60, DEVELOPED_INTL: 0.30, FIXED_INCOME: 0.10,
    },
    placement: fillPlacement({}),
    toleranceAbs: 0,
    minTradeUsd:  0,
  };

  const compositeBuys = (r: ReturnType<typeof rebalance>, ticker = 'FDKLX') =>
    r.trades.filter(t => t.forceTicker === ticker && t.deltaUsd > 0);
  const boughtFlags = (r: ReturnType<typeof rebalance>) =>
    r.flags.filter(f => f.kind === 'BLENDED_FUND_BOUGHT');

  describe('perfect cover — one composite replaces three individual buys', () => {
    // 401k holds only FDKLX, already at target proportions. A $10k contribution
    // buys 60/30/10 — exactly the fund's composition. The engine should emit a
    // single composite purchase of the fund instead of three per-class buys.
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K', newCash: 10_000 },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 100_000 },
    ];

    it('routes the whole contribution through the held blended fund', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      const legs = compositeBuys(r);
      expect(legs.length).toBe(3);
      expect(near(legs.reduce((s, t) => s + t.deltaUsd, 0), 10_000, 5)).toBe(true);
      // No stray per-class buys remain.
      expect(r.trades.filter(t => t.deltaUsd > 0 && !t.forceTicker)).toHaveLength(0);
    });

    it('legs respect the 60/30/10 composition', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      const leg = (ac: AssetClass) =>
        compositeBuys(r).find(t => t.assetClass === ac)?.deltaUsd ?? 0;
      expect(near(leg('US_LARGE_CAP'),   6_000, 5)).toBe(true);
      expect(near(leg('DEVELOPED_INTL'), 3_000, 5)).toBe(true);
      expect(near(leg('FIXED_INCOME'),   1_000, 5)).toBe(true);
    });

    it('emits one BLENDED_FUND_BOUGHT flag with the fund-level total', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      const bought = boughtFlags(r);
      expect(bought).toHaveLength(1);
      expect(bought[0].kind === 'BLENDED_FUND_BOUGHT' && bought[0].ticker).toBe('FDKLX');
      expect(bought[0].kind === 'BLENDED_FUND_BOUGHT' && bought[0].accountId).toBe('k401');
      expect(bought[0].kind === 'BLENDED_FUND_BOUGHT' &&
        near(bought[0].amountUsd, 10_000, 5)).toBe(true);
    });

    it('preserves the per-account net (Principle #3)', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      expect(near(accountSum(r.trades, 'k401'), 10_000, 5)).toBe(true);
    });
  });

  describe('close-but-not-exact — composite covers the binding portion, residual stays individual', () => {
    // Buy demand is 30k/15k/10k (US_LC/INTL/FI) against a 60/30/10 fund: the
    // first two legs absorb exactly at s = $50k, leaving a $5k FI residual that
    // must remain an individual buy.
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K', newCash: 55_000 },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 100_000 },
    ];
    const SKEWED: Strategy = {
      ...SIMPLE_STRAT,
      // Household after deposit = $155k. Targets put US_LC at 90k, INTL at 45k,
      // FI at 20k → buys of 30k/15k/10k on top of the fund's 60k/30k/10k.
      targets: { ...ZERO_TARGETS,
        US_LARGE_CAP: 90 / 155, DEVELOPED_INTL: 45 / 155, FIXED_INCOME: 20 / 155,
      },
    };

    it('emits a $50k composite plus a $5k individual FI buy', () => {
      const r = rebalance(accts, positions, SKEWED, {}, TDF, 0, 0);
      const legs = compositeBuys(r);
      expect(near(legs.reduce((s, t) => s + t.deltaUsd, 0), 50_000, 10)).toBe(true);
      const residual = r.trades.filter(t => t.deltaUsd > 0 && !t.forceTicker);
      expect(residual).toHaveLength(1);
      expect(residual[0].assetClass).toBe('FIXED_INCOME');
      expect(near(residual[0].deltaUsd, 5_000, 10)).toBe(true);
    });

    it('total spend equals the contribution (spend-neutral substitution)', () => {
      const r = rebalance(accts, positions, SKEWED, {}, TDF, 0, 0);
      expect(near(accountSum(r.trades, 'k401'), 55_000, 10)).toBe(true);
    });
  });

  describe('overbuy tolerance — target band gates the substitution', () => {
    // FDKC has a 3% cash sleeve the strategy targets at 0%. A zero-target class
    // has a zero-width band, so the only allowance is the minTradeUsd dust
    // clause (mirroring Step 11): the composite fires when the forced cash
    // slice is dust, and falls back to individual buys when it is material.
    //
    // The FDKC position is kept small (its $150 embedded cash is itself below
    // minTradeUsd) and the non-blended positions sit at the 60/30/10 target,
    // so the only engine action is deploying the contribution.
    const CASH_TDF = {
      FDKC: { US_LARGE_CAP: 0.58, DEVELOPED_INTL: 0.29, FIXED_INCOME: 0.10, CASH: 0.03 },
    };
    const accts = (cash: number): Account[] => [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K', newCash: cash },
    ];
    // Invested mix is exactly 60/30/10: US_LC 18k, INTL 9k, FI 3k (incl. FDKC's slices).
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKC',  marketValue:  5_000 },
      { accountId: 'k401', ticker: 'FXAIX', marketValue: 15_100 },
      { accountId: 'k401', ticker: 'VXUS',  marketValue:  7_550 },
      { accountId: 'k401', ticker: 'BND',   marketValue:  2_500 },
    ];
    const STRAT_250: Strategy = { ...SIMPLE_STRAT, minTradeUsd: 250 };

    it('fires when the forced cash over-buy is below minTradeUsd', () => {
      // $3k contribution → composite's cash slice ≈ $90; with the $150 already
      // embedded in the held FDKC, projected CASH lands at ≈ $240 < $250: the
      // dust allowance passes.
      const r = rebalance(accts(3_000), positions, STRAT_250, {}, CASH_TDF, 0, 0);
      expect(boughtFlags(r)).toHaveLength(1);
      expect(near(
        compositeBuys(r, 'FDKC').reduce((s, t) => s + t.deltaUsd, 0), 3_000, 25,
      )).toBe(true);
    });

    it('falls back to individual buys when the over-buy exceeds the band', () => {
      // $50k contribution → composite's cash slice ≈ $1.5k ≥ $250 and outside
      // the zero-width band for a 0%-target class: no composite.
      const r = rebalance(accts(50_000), positions, STRAT_250, {}, CASH_TDF, 0, 0);
      expect(boughtFlags(r)).toHaveLength(0);
      expect(compositeBuys(r, 'FDKC')).toHaveLength(0);
      // The three individual buys still execute.
      expect(r.trades.filter(t => t.deltaUsd > 0)).toHaveLength(3);
    });
  });

  describe('two competing blended funds — better fit wins', () => {
    // FDKLX (60/30/10) matches the buy direction exactly; FBAL (40/40/20) does
    // not. Only FDKLX should be bought.
    const TWO_FUNDS = {
      FDKLX: TDF_DECOMP,
      FBAL:  { US_LARGE_CAP: 0.40, DEVELOPED_INTL: 0.40, FIXED_INCOME: 0.20 },
    };
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K', newCash: 10_000 },
    ];
    // Current mix: US_LC 50k, INTL 35k, FI 15k. Targets sized so the $10k of
    // buys split exactly 60/30/10 — FDKLX's composition, not FBAL's.
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 50_000 },
      { accountId: 'k401', ticker: 'FBAL',  marketValue: 50_000 },
    ];
    const STRAT: Strategy = {
      ...SIMPLE_STRAT,
      targets: { ...ZERO_TARGETS,
        US_LARGE_CAP: 56 / 110, DEVELOPED_INTL: 38 / 110, FIXED_INCOME: 16 / 110,
      },
    };

    it('buys the fund whose composition matches the buy vector', () => {
      const r = rebalance(accts, positions, STRAT, {}, TWO_FUNDS, 0, 0);
      const bought = boughtFlags(r);
      expect(bought).toHaveLength(1);
      expect(bought[0].kind === 'BLENDED_FUND_BOUGHT' && bought[0].ticker).toBe('FDKLX');
      expect(compositeBuys(r, 'FBAL')).toHaveLength(0);
    });
  });

  describe('preferCompositeBuys: false disables the substitution', () => {
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K', newCash: 10_000 },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 100_000 },
    ];

    it('emits only individual per-class buys', () => {
      const OFF: Strategy = { ...SIMPLE_STRAT, preferCompositeBuys: false };
      const r = rebalance(accts, positions, OFF, {}, TDF, 0, 0);
      expect(compositeBuys(r)).toHaveLength(0);
      expect(boughtFlags(r)).toHaveLength(0);
      expect(r.trades.filter(t => t.deltaUsd > 0)).toHaveLength(3);
    });
  });

  describe('fit threshold — a single-class match never substitutes', () => {
    // Only US_LC is under target, so the account's buy vector has one leg. A
    // composite would not reduce trade count; the buy stays individual.
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K', newCash: 10_000 },
    ];
    // INTL and FI sit exactly at their post-deposit targets; the whole $10k is
    // US_LC demand.
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 50_000 },
      { accountId: 'k401', ticker: 'VXUS',  marketValue: 18_000 },
      { accountId: 'k401', ticker: 'BND',   marketValue: 12_000 },
    ];
    const STRAT: Strategy = {
      ...SIMPLE_STRAT,
      // Household after deposit = $90k. Current: US_LC 30k, INTL 33k, FI 17k.
      targets: { ...ZERO_TARGETS,
        US_LARGE_CAP: 40 / 90, DEVELOPED_INTL: 33 / 90, FIXED_INCOME: 17 / 90,
      },
    };

    it('leaves the lone buy leg as an individual trade', () => {
      const r = rebalance(accts, positions, STRAT, {}, TDF, 0, 0);
      expect(compositeBuys(r)).toHaveLength(0);
      expect(boughtFlags(r)).toHaveLength(0);
    });
  });

  describe('composite buy + non-blended sell in the same account nets correctly', () => {
    // GLD must be sold (0% alternatives target); the proceeds fund a 60/30/10
    // multi-class buy that FDKLX covers exactly. The sell and the composite
    // must net to zero through Step 8.5.
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K' },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 50_000 },
      { accountId: 'k401', ticker: 'GLD',   marketValue: 10_000 },
    ];

    it('sells GLD, buys the fund, per-account net stays zero', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      const sell = r.trades.find(t => t.deltaUsd < 0);
      expect(sell).toBeDefined();
      expect(near(sell!.deltaUsd, -10_000, 10)).toBe(true);
      expect(near(
        compositeBuys(r).reduce((s, t) => s + t.deltaUsd, 0), 10_000, 10,
      )).toBe(true);
      expect(near(accountSum(r.trades, 'k401'), 0, 10)).toBe(true);
    });
  });

  describe('no same-run buy+sell of one fund — Step 8.7 interaction', () => {
    // Drawdown forces a proportional FDKLX sale with compensating buys (the
    // Step 8.7 over-sell path). Those buy-backs must never route back into
    // FDKLX as a composite purchase — that would recommend buying and selling
    // the same fund in one run.
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K',
        rmdDueUsd: 2_000,
        availableTickers: ['FDKLX', 'FXAIX', 'VXUS'] },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 100_000 },
    ];

    it('never emits a buy leg against the fund being sold', () => {
      const r = rebalance(accts, positions, SIMPLE_STRAT, {}, TDF, 0, 0);
      expect(r.trades.some(t => t.forceTicker === 'FDKLX' && t.deltaUsd < 0)).toBe(true);
      expect(compositeBuys(r)).toHaveLength(0);
      expect(boughtFlags(r)).toHaveLength(0);
    });
  });

  describe('parent-level decomposition maps to child-level targeting', () => {
    // Real TDF decompositions use US_TOTAL_MARKET; the default strategy targets
    // the cap children. The effective composition must redistribute the parent
    // slice by the Russell weights so the composite lines up with child-level
    // buy demand.
    const PARENT_TDF = {
      FDKLX: { US_TOTAL_MARKET: 0.60, DEVELOPED_INTL: 0.30, FIXED_INCOME: 0.10 },
    };
    // Child-level targets: the 60% US sleeve splits 67/25/8 (Russell weights).
    const CHILD_STRAT: Strategy = {
      ...SIMPLE_STRAT,
      targets: { ...ZERO_TARGETS,
        US_LARGE_CAP: 0.60 * 0.67, US_MID_CAP: 0.60 * 0.25, US_SMALL_CAP: 0.60 * 0.08,
        DEVELOPED_INTL: 0.30, FIXED_INCOME: 0.10,
      },
    };
    const accts: Account[] = [
      { id: 'k401', name: '401k', institution: 'Empower', type: 'FOUR_OH_ONE_K', newCash: 10_000 },
    ];
    const positions: Position[] = [
      { accountId: 'k401', ticker: 'FDKLX', marketValue: 100_000 },
    ];

    it('routes the contribution through the fund with cap-child legs', () => {
      const r = rebalance(accts, positions, CHILD_STRAT, {}, PARENT_TDF, 0, 0);
      const legs = compositeBuys(r);
      expect(near(legs.reduce((s, t) => s + t.deltaUsd, 0), 10_000, 10)).toBe(true);
      const classes = new Set(legs.map(t => t.assetClass));
      expect(classes.has('US_LARGE_CAP')).toBe(true);
      expect(classes.has('US_MID_CAP')).toBe(true);
      expect(classes.has('US_SMALL_CAP')).toBe(true);
      expect(classes.has('US_TOTAL_MARKET')).toBe(false);
    });
  });
});

// ── Issue #215: held broad funds are implicit blended funds ──────────────────
//
// A held fund that classifies to a PARENT class (SWTSX → US_TOTAL_MARKET, BND →
// FIXED_INCOME) is really a blend of that parent's sleeves. Before #215 a lone
// sleeve trade was pinned to the fund with a misleading single-sleeve label and an
// unexecutable dollar amount. Now the fund flows through the blended-fund path:
// Step 8.7 sells it as a unit with composition-preserving buy-backs, and the
// resolver labels the merged sale by the fund's own class.
describe('Issue #215: broad fund treated as an implicit blended fund', () => {
  const classify = makeClassifier();

  const CAP_TILT: Strategy = {
    ...DEFAULT_STRATEGY,
    targets: { ...ZERO_TARGETS, US_LARGE_CAP: 0.79, US_MID_CAP: 0.05, US_SMALL_CAP: 0.16 },
    placement: fillPlacement({}),
    toleranceAbs: 0.05, toleranceRel: 0.25, minTradeUsd: 100,
  };
  // Single taxable account: SWTSX (total market) is the only mid-cap vehicle, while
  // FXAIX/VB absorb the large/small buy-backs. A custom cap tilt drives mid-cap
  // overweight, so only the mid sleeve needs to be sold.
  const capAccts: Account[] = [
    { id: 'tax', name: 'Taxable', institution: 'Schwab', type: 'TAXABLE' },
  ];
  const capPositions: Position[] = [
    { accountId: 'tax', ticker: 'SWTSX', marketValue: 100_000 },
    { accountId: 'tax', ticker: 'FXAIX', marketValue: 50_000 },
    { accountId: 'tax', ticker: 'VB',    marketValue: 10_000 },
  ];

  it('sells SWTSX as a unit labeled US_TOTAL_MARKET, not "SWTSX · Mid Cap"', () => {
    const r = rebalance(capAccts, capPositions, CAP_TILT, {}, {}, 0, 0);
    const resolved = resolveTradeVehicles(r.trades, capPositions, {}, classify, CAP_TILT.targets);
    const swtsx = resolved.find(t => t.ticker === 'SWTSX');
    expect(swtsx).toBeDefined();
    // The bug: a lone mid-cap sleeve mislabeled the SWTSX trade. Post-fix the merged
    // SWTSX sale carries the fund's true class and spans all three cap sleeves.
    expect(swtsx!.assetClass).toBe('US_TOTAL_MARKET');
    expect(swtsx!.deltaUsd).toBeLessThan(0);
    expect(new Set(swtsx!.mergedFrom!.map(m => m.assetClass)))
      .toEqual(new Set(['US_LARGE_CAP', 'US_MID_CAP', 'US_SMALL_CAP']));
    // No resolved trade is a lone SWTSX mid-cap sleeve.
    expect(resolved.some(t => t.ticker === 'SWTSX' && t.assetClass === 'US_MID_CAP' && !t.mergedFrom)).toBe(false);
  });

  it('emits BLENDED_FUND_SOLD for SWTSX, preserves account net, and hits target', () => {
    const r = rebalance(capAccts, capPositions, CAP_TILT, {}, {}, 0, 0);
    expect(r.flags.some(f => f.kind === 'BLENDED_FUND_SOLD' && f.ticker === 'SWTSX')).toBe(true);
    expect(r.flags.some(f => f.kind === 'BLENDED_FUND_OVERSELL')).toBe(false);
    expect(near(accountSum(r.trades, 'tax'), 0, 1)).toBe(true);
    expect(r.projectedWeights.US_LARGE_CAP).toBeCloseTo(0.79, 3);
    expect(r.projectedWeights.US_MID_CAP).toBeCloseTo(0.05, 3);
    expect(r.projectedWeights.US_SMALL_CAP).toBeCloseTo(0.16, 3);
  });

  // Broadened scope: a broad FIXED_INCOME fund with INDIVIDUAL child targets engages
  // the same composition-preserving machinery, labeled by its parent class.
  it('sells a broad FI fund (BND) as a unit labeled FIXED_INCOME under child targets', () => {
    const strat: Strategy = {
      ...DEFAULT_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TREASURY: 0.50, US_CORP_BOND: 0.05, MUNI_BOND: 0.35, TIPS: 0.05, INTL_BOND: 0.05 },
      placement: fillPlacement({}),
      toleranceAbs: 0.05, toleranceRel: 0.25, minTradeUsd: 100,
    };
    const accts: Account[] = [{ id: 'tax', name: 'Taxable', institution: 'Schwab', type: 'TAXABLE' }];
    const positions: Position[] = [
      { accountId: 'tax', ticker: 'BND',  marketValue: 100_000 }, // FIXED_INCOME (only corp/tips/intl source)
      { accountId: 'tax', ticker: 'GOVT', marketValue:  40_000 }, // US_TREASURY
      { accountId: 'tax', ticker: 'MUNY', marketValue:  40_000 }, // MUNI_BOND
    ];
    const r = rebalance(accts, positions, strat, {}, {}, 0, 0);
    expect(r.flags.some(f => f.kind === 'BLENDED_FUND_SOLD' && f.ticker === 'BND')).toBe(true);
    expect(near(accountSum(r.trades, 'tax'), 0, 1)).toBe(true);
    const resolved = resolveTradeVehicles(r.trades, positions, {}, classify, strat.targets);
    const bnd = resolved.find(t => t.ticker === 'BND');
    expect(bnd).toBeDefined();
    expect(bnd!.assetClass).toBe('FIXED_INCOME');
    expect(bnd!.deltaUsd).toBeLessThan(0);
    expect(bnd!.mergedFrom!.length).toBeGreaterThan(1);
  });

  // Acceptance criterion: a broad fund targeted at the PARENT (family) level must
  // stay byte-identical to pre-#215 behavior — the fund's effective decomposition
  // folds back to a single class, so Step 8.7 no-ops (no spurious flag, no churn).
  it('simple portfolio unchanged: parent-targeted BND sell raises no BLENDED_FUND_SOLD flag', () => {
    const strat: Strategy = {
      ...DEFAULT_STRATEGY,
      targets: { ...ZERO_TARGETS, FIXED_INCOME: 0.30, US_LARGE_CAP: 0.70 },
      placement: fillPlacement({ FIXED_INCOME: ['TAXABLE'] }),
      toleranceAbs: 0.05, toleranceRel: 0.25, minTradeUsd: 100,
    };
    const accts: Account[] = [{ id: 'tax', name: 'Taxable', institution: 'Schwab', type: 'TAXABLE' }];
    // 60% BND / 40% FXAIX — FI overweight vs a 30% target, so BND must be sold.
    const positions: Position[] = [
      { accountId: 'tax', ticker: 'BND',   marketValue: 60_000 },
      { accountId: 'tax', ticker: 'FXAIX', marketValue: 40_000 },
    ];
    const r = rebalance(accts, positions, strat, {}, {}, 0, 0);
    // The broad bond fund is sold, but as a single effective class — no composite
    // synthesis, no disclosure flag, no over-sell churn.
    expect(r.flags.some(f => f.kind === 'BLENDED_FUND_SOLD')).toBe(false);
    expect(r.flags.some(f => f.kind === 'BLENDED_FUND_OVERSELL')).toBe(false);
    // The FI sell still routes cleanly to BND, labeled by the targeted class.
    const resolved = resolveTradeVehicles(r.trades, positions, {}, classify, strat.targets);
    const fiSell = resolved.find(t => t.assetClass === 'FIXED_INCOME' && t.deltaUsd < 0);
    expect(fiSell?.ticker).toBe('BND');
    expect(fiSell?.mergedFrom).toBeUndefined();
    expect(near(accountSum(r.trades, 'tax'), 0, 1)).toBe(true);
  });
});
