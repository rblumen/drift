import { describe, it, expect } from 'vitest';
import type { Account, Position, AssetClass, Strategy } from './types';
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

describe('Goal 7: step 7.7 â€” redirectTaxableSells', () => {
  // â”€â”€ shared fixture â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Household $200k: taxable $60k US_LARGE_CAP, Roth $80k US_LARGE_CAP + $60k FI.
  // Target 50% LC / 50% FI â†’ need to sell $40k LC and buy $40k FI.
  // greedyPlace routes: all LC to Roth (TAX_ADVANTAGED first), FI split Taxable $60k / Roth $40k.
  // Without redirect: taxable sells $60k LC and buys $60k FI; Roth buys $20k LC and sells $20k FI.
  // With redirect: taxable keeps its LC; Roth sells $40k LC and buys $40k FI; taxable has 0 trades.
  const REDIRECT_ACCOUNTS: Account[] = [
    { id: 'taxable', name: 'Schwab',   institution: 'Schwab',   type: 'TAXABLE'  },
    { id: 'roth',    name: 'Roth IRA', institution: 'Fidelity', type: 'ROTH_IRA' },
  ];
  const REDIRECT_POSITIONS: Position[] = [
    { accountId: 'taxable', ticker: 'FXAIX', marketValue:  60_000 },  // US_LARGE_CAP
    { accountId: 'roth',    ticker: 'FXAIX', marketValue:  80_000 },  // US_LARGE_CAP
    { accountId: 'roth',    ticker: 'MUNY',  marketValue:  60_000 },  // FIXED_INCOME
  ];
  // Strategy: 50% US_LARGE_CAP / 50% FIXED_INCOME, zero tolerance.
  const REDIRECT_STRATEGY = {
    ...DEFAULT_STRATEGY,
    targets: { ...ZERO_TARGETS,
      US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.5, US_MID_CAP: 0, US_SMALL_CAP: 0,
      DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.5, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
    },
    toleranceAbs: 0,
    minTradeUsd: 0,
  };

  it('emits no TAXABLE_SALE â€” equity sell fully redirected to Roth', () => {
    const r = rebalance(REDIRECT_ACCOUNTS, REDIRECT_POSITIONS, REDIRECT_STRATEGY);
    expect(r.flags.filter(f => f.kind === 'TAXABLE_SALE')).toHaveLength(0);
  });

  it('taxable account has no sell trades at all', () => {
    const r = rebalance(REDIRECT_ACCOUNTS, REDIRECT_POSITIONS, REDIRECT_STRATEGY);
    const taxableSells = r.trades.filter(t => t.accountId === 'taxable' && t.deltaUsd < 0);
    expect(taxableSells).toHaveLength(0);
  });

  it('Roth sells US_LARGE_CAP (TA sell absorbs the rebalancing)', () => {
    const r = rebalance(REDIRECT_ACCOUNTS, REDIRECT_POSITIONS, REDIRECT_STRATEGY);
    const rothLcSell = r.trades.find(t => t.accountId === 'roth' && t.assetClass === 'US_LARGE_CAP');
    expect(rothLcSell).toBeDefined();
    expect(rothLcSell!.deltaUsd).toBeLessThan(0);
    expect(rothLcSell!.inTaxableAccount).toBe(false);
  });

  it('per-account net = 0 (no new cash)', () => {
    const r = rebalance(REDIRECT_ACCOUNTS, REDIRECT_POSITIONS, REDIRECT_STRATEGY);
    expect(near(accountSum(r.trades, 'taxable'), 0, 2)).toBe(true);
    expect(near(accountSum(r.trades, 'roth'),    0, 2)).toBe(true);
  });

  it('projected weights reach target after redirect', () => {
    const r = rebalance(REDIRECT_ACCOUNTS, REDIRECT_POSITIONS, REDIRECT_STRATEGY);
    expect(r.projectedWeights.US_LARGE_CAP).toBeCloseTo(0.5, 2);
    expect(r.projectedWeights.FIXED_INCOME).toBeCloseTo(0.5, 2);
  });

  // â”€â”€ partial redirect â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Roth holds only $10k LC (not enough to absorb the full $60k taxable sell).
  // Redirect absorbs $10k; taxable still sells the remaining $50k.
  it('partial redirect â€” taxable sell shrinks when TA can only absorb part of it', () => {
    const positions: Position[] = [
      { accountId: 'taxable', ticker: 'FXAIX', marketValue:  60_000 },  // LC
      { accountId: 'roth',    ticker: 'FXAIX', marketValue:  10_000 },  // LC (small)
      { accountId: 'roth',    ticker: 'MUNY',  marketValue: 130_000 },  // FI
    ];
    // Household $200k; target 25% LC ($50k) / 75% FI ($150k).
    // LC overweight by $20k: sell $20k. FI underweight by $20k: buy $20k.
    const strategy = {
      ...DEFAULT_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.25, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.75, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
      toleranceAbs: 0,
      minTradeUsd: 0,
    };
    const r = rebalance(REDIRECT_ACCOUNTS, positions, strategy);
    // Roth can absorb up to its target for LC. Any taxable sell should be â‰¤ original.
    const taxableLcSell = r.trades.find(t => t.accountId === 'taxable' && t.assetClass === 'US_LARGE_CAP');
    // Household is only $20k overweight LC overall. Any remaining taxable sell must be < $20k.
    if (taxableLcSell) {
      expect(Math.abs(taxableLcSell.deltaUsd)).toBeLessThan(20_000 + 1);
    }
    // Per-account net must still be 0.
    expect(near(accountSum(r.trades, 'taxable'), 0, 2)).toBe(true);
    expect(near(accountSum(r.trades, 'roth'),    0, 2)).toBe(true);
  });

  // â”€â”€ FIXED_INCOME sells in taxable are NOT redirected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // FI prefers TAXABLE, so selling FI in taxable is correct behaviour.
  // (This is the existing OVER_FI_POSITIONS test scenario.)
  it('does not redirect FIXED_INCOME sells â€” FI prefers TAXABLE', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE'         },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 300_000 },  // FI, $100k over
      { accountId: 'ira',    ticker: 'FZROX', marketValue: 700_000 },  // US_LARGE_CAP
    ];
    // Target: 20% FI ($200k), 80% LC ($800k). FI oversold.
    const strategy = {
      ...DEFAULT_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.8, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.2, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
      toleranceAbs: 0,
      minTradeUsd: 0,
    };
    const r = rebalance(accounts, positions, strategy);
    // The TAXABLE_SALE flag for FI should still be emitted.
    const fiSaleFlag = r.flags.find(f => f.kind === 'TAXABLE_SALE' && f.assetClass === 'FIXED_INCOME');
    expect(fiSaleFlag).toBeDefined();
  });

  // â”€â”€ TAXABLE-preferred class must not be used as compensating Y â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Setup: taxable holds LC (overweight) + FI; 401k holds LC + FI.
  // FI target is 60% â€” greedyPlace routes all $180k FI to taxable (fits within
  // the $200k taxable capacity). The taxable LC surplus ($130k) wouldâ€”without the
  // guardâ€”be redirected using FI as the compensating Y class, pushing $100k of FI
  // into the 401k and leaving taxable with only $30k of FI. The guard must prevent
  // FI from ever being used as Y because its primary placement preference is TAXABLE.
  it('FI-as-Y guard: FIXED_INCOME never used as redirect compensator', () => {
    const accts: Account[] = [
      { id: 'taxable', name: 'Schwab', institution: 'Schwab', type: 'TAXABLE' },
      { id: 'k401',    name: '401k',   institution: 'Empower', type: 'FOUR_OH_ONE_K',
        allowedAssetClasses: ['US_LARGE_CAP', 'FIXED_INCOME'] as AssetClass[] },
    ];
    const positions: Position[] = [
      { accountId: 'taxable', ticker: 'FXAIX', marketValue: 150_000 }, // US_LARGE_CAP
      { accountId: 'taxable', ticker: 'MUNY',  marketValue:  50_000 }, // FIXED_INCOME
      { accountId: 'k401',    ticker: 'FXAIX', marketValue:  50_000 }, // US_LARGE_CAP
      { accountId: 'k401',    ticker: 'FXNAX', marketValue:  50_000 }, // FIXED_INCOME
    ];
    // Total $300k. Target: 40% LC ($120k), 60% FI ($180k).
    // Placement: FI â†’ TAXABLE only; LC â†’ TAX_ADVANTAGED first.
    const strategy = {
      ...DEFAULT_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.4, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.6, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
      toleranceAbs: 0,
      minTradeUsd: 0,
    };
    const r = rebalance(accts, positions, strategy);

    // FI buy must land in taxable â€” not in the 401k.
    const taxableFiBuy = tradeFor(r.trades, 'taxable', 'FIXED_INCOME');
    expect(taxableFiBuy).toBeDefined();
    expect(taxableFiBuy!.deltaUsd).toBeGreaterThan(0);

    // 401k must not buy FI. It may sell its existing position (delta < 0) or have no trade.
    // A positive delta means FI was incorrectly swapped into the 401k as compensating Y.
    const k401FiTrade = tradeFor(r.trades, 'k401', 'FIXED_INCOME');
    expect(k401FiTrade?.deltaUsd ?? -1).toBeLessThan(0);

    // Projected weights must still reach targets despite the constrained redirect.
    expect(r.projectedWeights.FIXED_INCOME).toBeCloseTo(0.6, 2);
    expect(r.projectedWeights.US_LARGE_CAP).toBeCloseTo(0.4, 2);

    // Per-account net = 0 (no new cash).
    expect(near(accountSum(r.trades, 'taxable'), 0, 2)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),    0, 2)).toBe(true);
  });

  // â”€â”€ invariants survive redirect â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  it('multi-account net-zero preserved across all accounts after redirect', () => {
    const accounts: Account[] = [
      { id: 'taxable', name: 'Taxable', institution: 'Schwab',   type: 'TAXABLE'         },
      { id: 'tira',    name: 'Trad IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
      { id: 'roth',    name: 'Roth IRA', institution: 'Fidelity', type: 'ROTH_IRA'        },
    ];
    const positions: Position[] = [
      { accountId: 'taxable', ticker: 'FXAIX', marketValue:  50_000 },  // LC
      { accountId: 'tira',    ticker: 'FXAIX', marketValue: 100_000 },  // LC
      { accountId: 'tira',    ticker: 'MUNY',  marketValue:  50_000 },  // FI
      { accountId: 'roth',    ticker: 'FXAIX', marketValue:  75_000 },  // LC
      { accountId: 'roth',    ticker: 'MUNY',  marketValue:  25_000 },  // FI
    ];
    const strategy = {
      ...DEFAULT_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.6, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.4, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
      toleranceAbs: 0,
      minTradeUsd: 0,
    };
    const r = rebalance(accounts, positions, strategy);
    expect(near(accountSum(r.trades, 'taxable'), 0, 2)).toBe(true);
    expect(near(accountSum(r.trades, 'tira'),    0, 2)).toBe(true);
    expect(near(accountSum(r.trades, 'roth'),    0, 2)).toBe(true);
    // Projected weights must still match targets.
    expect(r.projectedWeights.US_LARGE_CAP).toBeCloseTo(0.6, 2);
    expect(r.projectedWeights.FIXED_INCOME).toBeCloseTo(0.4, 2);
  });
});

// â”€â”€â”€ backlog #17 â€” account-count minimization (concentrate-then-spill) â”€â”€â”€â”€â”€â”€â”€â”€
//
// greedyPlace now fills the largest-capacity eligible account first, spilling to
// additional accounts only when the first is exhausted.  Proportional spreading
// across all same-bucket accounts is replaced by this "waterfall" logic.

describe('Goal 6: tax-advantaged-first rebalancing', () => {
  // Reuses the step 7.7 fully-redirectable scenario: taxable $60k large-cap +
  // Roth $80k large-cap + $60k fixed income, with a 50/50 LC/FI target.
  const ACCOUNTS: Account[] = [
    { id: 'taxable', name: 'Schwab',   institution: 'Schwab',   type: 'TAXABLE'  },
    { id: 'roth',    name: 'Roth IRA', institution: 'Fidelity', type: 'ROTH_IRA' },
  ];
  const POSITIONS: Position[] = [
    { accountId: 'taxable', ticker: 'FXAIX', marketValue: 60_000 },
    { accountId: 'roth',    ticker: 'FXAIX', marketValue: 80_000 },
    { accountId: 'roth',    ticker: 'MUNY',  marketValue: 60_000 },
  ];
  const STRAT: Strategy = {
    ...DEFAULT_STRATEGY,
    targets: { ...ZERO_TARGETS,
      US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.5, US_MID_CAP: 0, US_SMALL_CAP: 0,
      DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.5, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
    },
    toleranceAbs: 0,
    minTradeUsd: 0,
  };

  const taxableSold = (flags: ReturnType<typeof rebalance>['flags']) =>
    flags.reduce((s, f) => s + (f.kind === 'TAXABLE_SALE' ? f.amountUsd : 0), 0);

  it('default (preference on) redirects the equity sell â€” no taxable sale, no avoidable flag', () => {
    const r = rebalance(ACCOUNTS, POSITIONS, STRAT);
    expect(taxableSold(r.flags)).toBe(0);
    expect(r.flags.some(f => f.kind === 'TAXABLE_REBALANCE_AVOIDABLE')).toBe(false);
  });

  it('disabling the preference produces a taxable sale and flags it as avoidable', () => {
    const r = rebalance(ACCOUNTS, POSITIONS, { ...STRAT, preferTaxAdvantagedRebalance: false });
    expect(taxableSold(r.flags)).toBeGreaterThan(0);
    expect(r.flags.some(f => f.kind === 'TAXABLE_REBALANCE_AVOIDABLE')).toBe(true);
  });

  it('never sells more in taxable with the preference on than off', () => {
    const on  = rebalance(ACCOUNTS, POSITIONS, { ...STRAT, preferTaxAdvantagedRebalance: true });
    const off = rebalance(ACCOUNTS, POSITIONS, { ...STRAT, preferTaxAdvantagedRebalance: false });
    expect(taxableSold(on.flags)).toBeLessThanOrEqual(taxableSold(off.flags) + 1e-6);
  });
});

// â”€â”€â”€ Blended-fund composite sells (issue #40) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// A blended fund (TDF, balanced fund) is a single position whose composition is
// fixed â€” selling N% of it sells N% of every sub-class proportionally. Before
// #40 the engine treated all decomposed positions as frozen; now they are
// sellable as a whole, with Step 8.7 enforcing the proportionality constraint
// and routing compensating buys to keep per-account net invariants intact.
