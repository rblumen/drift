import { describe, it, expect } from 'vitest';
import type { Account, Position, AssetClass, Strategy } from './types';
import { ALL_ASSET_CLASSES } from './types';
import { DEFAULT_STRATEGY } from './strategy';
import { rebalance } from './rebalance';
import { tradeFor, NO_POSITIONS } from './testkit';
import { zeroByClass } from './utils';
import { strategySchema } from '../ingest/schema';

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

// â”€â”€â”€ shared fixtures â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// Greenfield accounts: value comes entirely from newCash, no existing positions.
const BASE_ACCOUNTS: Account[] = [
  { id: 'schwab', name: 'Schwab Brokerage',   institution: 'Schwab',   type: 'TAXABLE',         newCash: 200_000 },
  { id: 'ira',    name: 'Fidelity Trad IRA',   institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 300_000 },
  { id: 'k401',   name: 'Empower 401k',        institution: 'Empower',  type: 'FOUR_OH_ONE_K',   newCash: 500_000 },
];

// Positions that exactly match the Â§9 target location â€” used for tolerance tests.
const ON_TARGET_POSITIONS: Position[] = [
  { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
  { accountId: 'ira',    ticker: 'GLD',   marketValue:   9_375 },
  { accountId: 'ira',    ticker: 'FPADX', marketValue:  11_250 },
  { accountId: 'ira',    ticker: 'FZILX', marketValue:  63_750 },
  { accountId: 'ira',    ticker: 'FZROX', marketValue: 215_625 },
  { accountId: 'k401',   ticker: 'GLD',   marketValue:  15_625 },
  { accountId: 'k401',   ticker: 'VWO',   marketValue:  18_750 },
  { accountId: 'k401',   ticker: 'VXUS',  marketValue: 106_250 },
  { accountId: 'k401',   ticker: 'FSKAX', marketValue: 359_375 },
];

const ACCOUNTS_NO_CASH: Account[] = BASE_ACCOUNTS.map(a => ({ ...a, newCash: undefined }));

// Zero-tolerance strategy: disables the Â±5% suppression band so all asset classes
// participate in placement. Needed for greenfield tests where small-target classes
// (ALTERNATIVES 2.5%, EMERGING_INTL 3%) would otherwise fall inside the default 5% band.
const ZERO_TOL_STRATEGY = { ...DEFAULT_STRATEGY, toleranceAbs: 0 };


// â”€â”€â”€ Â§9 base case: $200k taxable Â· $300k IRA Â· $500k 401k â†’ $1M â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('Goal 4: base case â€” Â§9 worked example (greenfield $1M)', () => {
  // Use ZERO_TOL_STRATEGY: ALTERNATIVES (2.5%) and EMERGING_INTL (3%) sit inside
  // the default 5% band, so they'd be suppressed with the default strategy. These
  // tests validate placement math, not tolerance behavior.

  it('householdValue = $1M', () => {
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(r.householdValue).toBe(1_000_000);
  });

  it('schwab receives all $200k as FIXED_INCOME', () => {
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(tradeFor(r.trades, 'schwab', 'FIXED_INCOME')?.deltaUsd).toBeCloseTo(200_000, 0);
  });

  it('ALTERNATIVES goes entirely to k401 (largest-capacity TA account, backlog #17)', () => {
    // Concentrate-then-spill: k401 has the most TAX_ADVANTAGED capacity ($500k vs IRA $300k)
    // so it absorbs all $25k of ALTERNATIVES before IRA is touched.
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(tradeFor(r.trades, 'k401', 'ALTERNATIVES')?.deltaUsd).toBeCloseTo(25_000, 0);
    expect(tradeFor(r.trades, 'ira',  'ALTERNATIVES')).toBeUndefined();
  });

  it('schwab holds nothing except FIXED_INCOME (taxable is exactly full)', () => {
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    const schwabClasses = r.trades.filter(t => t.accountId === 'schwab').map(t => t.assetClass);
    expect(schwabClasses).toEqual(['FIXED_INCOME']);
  });

  it('each account trade sum matches its capacity', () => {
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(near(accountSum(r.trades, 'schwab'), 200_000)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'),    300_000)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),   500_000)).toBe(true);
  });

  it('no PLACEMENT_SPILLOVER', () => {
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(r.flags.filter(f => f.kind === 'PLACEMENT_SPILLOVER')).toHaveLength(0);
  });
});

// â”€â”€â”€ Â§9 spillover case: $300k taxable Â· $300k IRA Â· $400k 401k â†’ $1M â”€â”€â”€â”€â”€â”€â”€â”€
// Taxable now exceeds the FI sleeve, so equities must land there.

describe('Goal 6: spillover case â€” taxable > FI target', () => {
  const ACCOUNTS_300K_TAXABLE: Account[] = [
    { id: 'schwab', name: 'Schwab Brokerage',   institution: 'Schwab',   type: 'TAXABLE',         newCash: 300_000 },
    { id: 'ira',    name: 'Fidelity Trad IRA',   institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 300_000 },
    { id: 'k401',   name: 'Empower 401k',        institution: 'Empower',  type: 'FOUR_OH_ONE_K',   newCash: 400_000 },
  ];

  // Stocks that don't fit in the tax-advantaged accounts land in taxable. That is
  // their ordinary home, so it is not flagged as spillover (#419).
  const STOCKS = ['US_LARGE_CAP', 'US_MID_CAP', 'US_SMALL_CAP', 'DEVELOPED_INTL', 'DEVELOPED_EUROPE', 'DEVELOPED_PACIFIC', 'EMERGING_INTL'];

  it('stocks landing in taxable are not flagged as spillover (#419)', () => {
    const r = rebalance(ACCOUNTS_300K_TAXABLE, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(
      r.flags.some(f => f.kind === 'PLACEMENT_SPILLOVER' && f.bucket === 'TAXABLE' && STOCKS.includes(f.assetClass)),
    ).toBe(false);
  });

  it('about $100k of stocks lands in taxable (the room left after fixed income)', () => {
    const r = rebalance(ACCOUNTS_300K_TAXABLE, NO_POSITIONS, ZERO_TOL_STRATEGY);
    const inTaxable = r.trades
      .filter(t => t.accountId === 'schwab' && STOCKS.includes(t.assetClass))
      .reduce((sum, t) => sum + t.deltaUsd, 0);
    expect(near(inTaxable, 100_000)).toBe(true);
  });

  it('schwab holds FIXED_INCOME plus at least one equity sub-class', () => {
    const r = rebalance(ACCOUNTS_300K_TAXABLE, NO_POSITIONS, ZERO_TOL_STRATEGY);
    const classes = r.trades.filter(t => t.accountId === 'schwab').map(t => t.assetClass);
    expect(classes).toContain('FIXED_INCOME');
    const US_EQUITY = ['US_LARGE_CAP', 'US_MID_CAP', 'US_SMALL_CAP'] as const;
    expect(classes.some(c => (US_EQUITY as readonly string[]).includes(c))).toBe(true);
  });

  it('each account trade sum still matches its capacity', () => {
    const r = rebalance(ACCOUNTS_300K_TAXABLE, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(near(accountSum(r.trades, 'schwab'), 300_000)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'),    300_000)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),   400_000)).toBe(true);
  });
});

// â”€â”€â”€ constrained 401k menu â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// 401k only has index-fund elections â€” no ALTERNATIVES ticker.

describe('Goal 2: constrained 401k â€” no ALTERNATIVES in fund menu', () => {
  const CONSTRAINED_ACCOUNTS: Account[] = [
    { id: 'schwab', name: 'Schwab Brokerage', institution: 'Schwab',   type: 'TAXABLE',         newCash: 200_000 },
    { id: 'ira',    name: 'Fidelity Trad IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 300_000 },
    {
      id: 'k401', name: 'Empower 401k', institution: 'Empower', type: 'FOUR_OH_ONE_K', newCash: 500_000,
      // Typical 401k menu: cap-class index funds + INTL + bond + MM.
      // No alternatives/crypto/metals. Uses FXAIX/FSMDX/FSSNX for LC/MC/SC.
      availableTickers: ['FXAIX', 'FSMDX', 'FSSNX', 'VXUS', 'VWO', 'FXNAX', 'VMFXX'],
    },
  ];

  it('401k receives zero ALTERNATIVES', () => {
    const r = rebalance(CONSTRAINED_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(tradeFor(r.trades, 'k401', 'ALTERNATIVES')).toBeUndefined();
  });

  it('all $25k ALTERNATIVES go to IRA', () => {
    const r = rebalance(CONSTRAINED_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(tradeFor(r.trades, 'ira', 'ALTERNATIVES')?.deltaUsd).toBeCloseTo(25_000, 0);
  });

  it('IRA trade total still equals its capacity ($300k)', () => {
    const r = rebalance(CONSTRAINED_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(near(accountSum(r.trades, 'ira'), 300_000)).toBe(true);
  });

  it('401k trade total still equals its capacity ($500k)', () => {
    const r = rebalance(CONSTRAINED_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(near(accountSum(r.trades, 'k401'), 500_000)).toBe(true);
  });
});

// â”€â”€â”€ tolerance suppression â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('Goal 5: tolerance â€” portfolio exactly at target', () => {
  it('returns no trades', () => {
    const r = rebalance(ACCOUNTS_NO_CASH, ON_TARGET_POSITIONS, DEFAULT_STRATEGY);
    expect(r.trades).toHaveLength(0);
  });

  it('emits WITHIN_TOLERANCE for every asset class', () => {
    const r = rebalance(ACCOUNTS_NO_CASH, ON_TARGET_POSITIONS, DEFAULT_STRATEGY);
    expect(r.flags.filter(f => f.kind === 'WITHIN_TOLERANCE')).toHaveLength(ALL_ASSET_CLASSES.length);
  });
});

// â”€â”€â”€ 5/25 rule â€” relative tolerance band (issue #2) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Bogleheads / Swedroe rule: a class is out of tolerance when its drift exceeds
// either of two bands â€” the *tighter* wins:
//   â€¢ absolute: Â±toleranceAbs  (e.g. Â±5pp)
//   â€¢ relative: Â±toleranceRel Ã— target  (e.g. 25% of target)
//
// For small sleeves the relative band fires first; for large sleeves the absolute
// band fires first.

describe('Goal 5: 5/25 rule â€” relative tolerance band', () => {
  // Two accounts, $1M household, simple two-class strategy.
  const TWO_ACCT: Account[] = [
    { id: 'ira',  name: 'IRA',  institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
    { id: 'tax', name: 'Taxable', institution: 'Schwab',   type: 'TAXABLE'        },
  ];

  // Target 90% LC / 10% FI. With toleranceAbs=0.05 and toleranceRel=0.25:
  //   LC eff tol = min(0.05, 0.25Ã—0.90) = 0.05  (absolute wins)
  //   FI eff tol = min(0.05, 0.25Ã—0.10) = 0.025 (relative wins â€” tighter)
  const LC90_FI10 = {
    ...DEFAULT_STRATEGY,
    targets: { ...ZERO_TARGETS,
      US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.90, US_MID_CAP: 0, US_SMALL_CAP: 0,
      DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.10, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
    },
    toleranceAbs: 0.05,
    toleranceRel: 0.25,
    minTradeUsd: 0,
  };

  it('relative band fires first for a small-target class (3pp drift on a 10% target)', () => {
    // FI = 7% (drift 3pp). Absolute (5pp) passes; relative (2.5pp) fails â†’ OOT.
    const positions: Position[] = [
      { accountId: 'ira', ticker: 'FXAIX', marketValue: 930_000 },  // LC = 93%
      { accountId: 'tax', ticker: 'MUNY',  marketValue:  70_000 },  // FI = 7%
    ];
    const r = rebalance(TWO_ACCT, positions, LC90_FI10);
    const fiTolFlag = r.flags.find(f => f.kind === 'WITHIN_TOLERANCE' && f.assetClass === 'FIXED_INCOME');
    expect(fiTolFlag).toBeUndefined();
    // The engine should generate trades to bring FI back to target.
    expect(r.trades.some(t => t.assetClass === 'FIXED_INCOME')).toBe(true);
  });

  it('relative band passes when drift stays within 25% of target', () => {
    // FI = 8% (drift 2pp). Relative band = 2.5pp â†’ still within.
    const positions: Position[] = [
      { accountId: 'ira', ticker: 'FXAIX', marketValue: 920_000 },
      { accountId: 'tax', ticker: 'MUNY',  marketValue:  80_000 },
    ];
    const r = rebalance(TWO_ACCT, positions, LC90_FI10);
    const fiTolFlag = r.flags.find(f => f.kind === 'WITHIN_TOLERANCE' && f.assetClass === 'FIXED_INCOME');
    expect(fiTolFlag).toBeDefined();
  });

  it('absolute band dominates for a large-target class (4pp drift on a 90% target)', () => {
    // LC = 86% (drift 4pp). Absolute (5pp) passes; relative (22.5pp) would not
    // fire either â€” but it's the absolute band that determines suppression here.
    const positions: Position[] = [
      { accountId: 'ira', ticker: 'FXAIX', marketValue: 860_000 },
      { accountId: 'tax', ticker: 'MUNY',  marketValue: 140_000 },  // FI = 14% (drift 4pp)
    ];
    const r = rebalance(TWO_ACCT, positions, LC90_FI10);
    // Both classes are out of tolerance â€” LC by absolute band, FI by relative band.
    // The point of this test: LC is the larger sleeve and is within absolute band.
    // But because they're paired in a single portfolio, FI's 4pp drift (>2.5pp relative)
    // makes it OOT. LC's 4pp drift (<5pp absolute) is the absolute-dominant case.
    const lcTolFlag = r.flags.find(f => f.kind === 'WITHIN_TOLERANCE' && f.assetClass === 'US_LARGE_CAP');
    expect(lcTolFlag).toBeDefined();
  });

  it('disabling relative band (toleranceRel=1) reverts to absolute-only behaviour', () => {
    // FI = 7% (drift 3pp). With toleranceRel=1, eff = min(0.05, 0.10) = 0.05.
    // Drift (3pp) < 5pp â†’ within tolerance, no trades for FI.
    const positions: Position[] = [
      { accountId: 'ira', ticker: 'FXAIX', marketValue: 930_000 },
      { accountId: 'tax', ticker: 'MUNY',  marketValue:  70_000 },
    ];
    const r = rebalance(TWO_ACCT, positions, { ...LC90_FI10, toleranceRel: 1.0 });
    const fiTolFlag = r.flags.find(f => f.kind === 'WITHIN_TOLERANCE' && f.assetClass === 'FIXED_INCOME');
    expect(fiTolFlag).toBeDefined();
  });

  it('legacy strategy without toleranceRel defaults to 0.25', () => {
    // Same drift as the first test (FI = 7% on a 10% target â†’ 3pp drift). With the
    // default toleranceRel of 0.25 implicit, the relative band (2.5pp) fires.
    // The default comes from the saved-state schema (#341), so load it through that.
    const legacy = { ...LC90_FI10 };
    delete (legacy as { toleranceRel?: number }).toleranceRel;
    const legacyStrategy = strategySchema.parse(legacy) as Strategy;
    expect(legacyStrategy.toleranceRel).toBe(0.25);
    const positions: Position[] = [
      { accountId: 'ira', ticker: 'FXAIX', marketValue: 930_000 },
      { accountId: 'tax', ticker: 'MUNY',  marketValue:  70_000 },
    ];
    const r = rebalance(TWO_ACCT, positions, legacyStrategy);
    const fiTolFlag = r.flags.find(f => f.kind === 'WITHIN_TOLERANCE' && f.assetClass === 'FIXED_INCOME');
    expect(fiTolFlag).toBeUndefined();
  });
});

// â”€â”€â”€ UNMAPPED_HOLDING â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('Disclosure: UNMAPPED_HOLDING flag', () => {
  it('emits one flag per unrecognized ticker', () => {
    const r = rebalance(
      BASE_ACCOUNTS,
      [{ accountId: 'schwab', ticker: 'MYSTERY_FUND', marketValue: 10_000 }],
      DEFAULT_STRATEGY,
    );
    const flags = r.flags.filter(f => f.kind === 'UNMAPPED_HOLDING');
    expect(flags).toHaveLength(1);
    expect(flags[0].kind === 'UNMAPPED_HOLDING' && flags[0].ticker).toBe('MYSTERY_FUND');
  });

  it('does not emit the same ticker twice', () => {
    const r = rebalance(
      BASE_ACCOUNTS,
      [
        { accountId: 'schwab', ticker: 'MYSTERY_FUND', marketValue: 5_000 },
        { accountId: 'ira',    ticker: 'MYSTERY_FUND', marketValue: 5_000 },
      ],
      DEFAULT_STRATEGY,
    );
    expect(r.flags.filter(f => f.kind === 'UNMAPPED_HOLDING')).toHaveLength(1);
  });
});

// â”€â”€â”€ minTradeUsd suppression â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('Goal 10: minTradeUsd suppression', () => {
  it('suppresses all trades when minTradeUsd exceeds every delta', () => {
    const strategy = { ...DEFAULT_STRATEGY, toleranceAbs: 0, minTradeUsd: 2_000_000 };
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, strategy);
    expect(r.trades).toHaveLength(0);
  });

  it('does not suppress trades when minTradeUsd is zero', () => {
    const strategy = { ...DEFAULT_STRATEGY, toleranceAbs: 0, minTradeUsd: 0 };
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, strategy);
    expect(r.trades.length).toBeGreaterThan(0);
  });
});

// â”€â”€â”€ zero-net-balance invariant â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// With the tolerance-locking fix, Î£ trade deltas per account must equal newCash
// (i.e. sells and buys within an account cancel out, leaving only cash deployment).

describe('Goal 3: zero-net-balance invariant â€” tolerance with partial drift', () => {
  // Positions that are CLOSE to Â§9 targets but not exact; some classes
  // are within the default 5% band, some are out of tolerance. The old code
  // would generate non-zero net deltas per account; the fixed code must not.
  const DRIFTED_POSITIONS: Position[] = [
    // schwab: $210k FI (target $200k â€” $10k over, within 5% of $1M = $50k band)
    { accountId: 'schwab', ticker: 'MUNY',  marketValue: 210_000 },
    // IRA: slightly off across multiple classes
    { accountId: 'ira',    ticker: 'FZROX', marketValue: 170_000 },  // US: short
    { accountId: 'ira',    ticker: 'FZILX', marketValue:  80_000 },  // INTL: over
    { accountId: 'ira',    ticker: 'FPADX', marketValue:  11_250 },
    { accountId: 'ira',    ticker: 'GLD',   marketValue:   9_375 },
    // 401k: slightly off
    { accountId: 'k401',   ticker: 'FSKAX', marketValue: 319_375 },  // US: short
    { accountId: 'k401',   ticker: 'VXUS',  marketValue: 106_250 },
    { accountId: 'k401',   ticker: 'VWO',   marketValue:  18_750 },
    { accountId: 'k401',   ticker: 'GLD',   marketValue:  15_625 },
  ];

  it('net trade delta per account = 0 (no new cash, out-of-tolerance classes)', () => {
    const strategy = { ...DEFAULT_STRATEGY, toleranceAbs: 0 };
    const r = rebalance(ACCOUNTS_NO_CASH, DRIFTED_POSITIONS, strategy);
    // Allow $2 rounding tolerance.
    expect(near(accountSum(r.trades, 'schwab'), 0, 2)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'),    0, 2)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),   0, 2)).toBe(true);
  });

  it('net trade delta per account = 0 even when some classes are within tolerance', () => {
    // Default 5% tolerance suppresses some classes; the remaining must still balance.
    const r = rebalance(ACCOUNTS_NO_CASH, DRIFTED_POSITIONS, DEFAULT_STRATEGY);
    expect(near(accountSum(r.trades, 'schwab'), 0, 2)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'),    0, 2)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),   0, 2)).toBe(true);
  });
});

// â”€â”€â”€ locked accounts â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('Goal 1: locked accounts', () => {
  const LOCKED_IRA_ACCOUNTS: Account[] = [
    { id: 'schwab', name: 'Schwab Brokerage',   institution: 'Schwab',   type: 'TAXABLE',         newCash: 200_000 },
    { id: 'ira',    name: 'Fidelity Trad IRA',   institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 300_000, locked: true },
    { id: 'k401',   name: 'Empower 401k',        institution: 'Empower',  type: 'FOUR_OH_ONE_K',   newCash: 500_000 },
  ];

  it('locked account contributes to householdValue', () => {
    const r = rebalance(LOCKED_IRA_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(r.householdValue).toBe(1_000_000);
  });

  it('locked account contributes to currentWeights', () => {
    // IRA has $300k in FIXED_INCOME; locked but still counted in weights.
    const POSITIONS_WITH_LOCKED_IRA: Position[] = [
      { accountId: 'ira', ticker: 'MUNY', marketValue: 300_000 },
    ];
    const accts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab', type: 'TAXABLE',         newCash: 200_000 },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA', locked: true },
      { id: 'k401',   name: '401k',   institution: 'Empower',  type: 'FOUR_OH_ONE_K',   newCash: 500_000 },
    ];
    const r = rebalance(accts, POSITIONS_WITH_LOCKED_IRA, ZERO_TOL_STRATEGY);
    expect(r.currentWeights.FIXED_INCOME).toBeCloseTo(0.3, 3);  // 300k/1M
  });

  it('generates zero trades for a locked account', () => {
    const r = rebalance(LOCKED_IRA_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    const iraTrades = r.trades.filter(t => t.accountId === 'ira');
    expect(iraTrades).toHaveLength(0);
  });

  it('remaining (non-locked) accounts still balance to their capacity', () => {
    const r = rebalance(LOCKED_IRA_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    // schwab + k401 together have $700k of free capacity to deploy.
    expect(near(accountSum(r.trades, 'schwab') + accountSum(r.trades, 'k401'), 700_000)).toBe(true);
  });

  it('net trade delta per non-locked account = newCash only', () => {
    // greenfield: all new cash â†’ each account's net delta should equal its newCash
    const r = rebalance(LOCKED_IRA_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(near(accountSum(r.trades, 'schwab'), 200_000)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),   500_000)).toBe(true);
  });
});

// â”€â”€â”€ locked positions â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('Goal 1: locked positions', () => {
  // On-target portfolio except FZROX in 401k is locked.
  const LOCKED_POS_ACCOUNTS: Account[] = ACCOUNTS_NO_CASH;
  const BASE_LOCKED_POSITIONS: Position[] = [
    { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
    { accountId: 'ira',    ticker: 'GLD',   marketValue:   9_375 },
    { accountId: 'ira',    ticker: 'FPADX', marketValue:  11_250 },
    { accountId: 'ira',    ticker: 'FZILX', marketValue:  63_750 },
    { accountId: 'ira',    ticker: 'FZROX', marketValue: 215_625 },
    { accountId: 'k401',   ticker: 'GLD',   marketValue:  15_625 },
    { accountId: 'k401',   ticker: 'VWO',   marketValue:  18_750 },
    { accountId: 'k401',   ticker: 'VXUS',  marketValue: 106_250 },
    // FSKAX locked â€” should never appear in a sell trade
    { accountId: 'k401',   ticker: 'FSKAX', marketValue: 259_375, locked: true },
    // Extra cash overweight in US â€” needs to be rebalanced elsewhere
    { accountId: 'k401',   ticker: 'FSKAX', marketValue: 100_000 },
  ];

  it('locked position still counted in currentWeights (via cap sub-classes)', () => {
    const r = rebalance(LOCKED_POS_ACCOUNTS, BASE_LOCKED_POSITIONS, ZERO_TOL_STRATEGY);
    // US_TOTAL_MARKET is redistributed to LC/MC/SC via RUSSELL_CAP_SPLIT.
    // Total US equity: 259375 + 100000 (k401) + 215625 (ira) = 575000 â†’ ~57.5% combined.
    const usEquityWeight =
      r.currentWeights.US_LARGE_CAP +
      r.currentWeights.US_MID_CAP  +
      r.currentWeights.US_SMALL_CAP;
    expect(usEquityWeight).toBeGreaterThan(0.5);
  });

  it('no trade reduces cap sub-class beyond the unlocked portion', () => {
    const r = rebalance(LOCKED_POS_ACCOUNTS, BASE_LOCKED_POSITIONS, ZERO_TOL_STRATEGY);
    // k401 FSKAX: $259k locked + $100k unlocked â†’ redistributed via Russell weights.
    // Unlocked cap capacity: LC â‰ˆ $67k, MC â‰ˆ $25k, SC â‰ˆ $8k.
    const lcSell = r.trades.find(t => t.accountId === 'k401' && t.assetClass === 'US_LARGE_CAP');
    if (lcSell && lcSell.deltaUsd < 0) {
      expect(Math.abs(lcSell.deltaUsd)).toBeLessThanOrEqual(100_000 * 0.67 + 1);
    }
    const mcSell = r.trades.find(t => t.accountId === 'k401' && t.assetClass === 'US_MID_CAP');
    if (mcSell && mcSell.deltaUsd < 0) {
      expect(Math.abs(mcSell.deltaUsd)).toBeLessThanOrEqual(100_000 * 0.25 + 1);
    }
    const scSell = r.trades.find(t => t.accountId === 'k401' && t.assetClass === 'US_SMALL_CAP');
    if (scSell && scSell.deltaUsd < 0) {
      expect(Math.abs(scSell.deltaUsd)).toBeLessThanOrEqual(100_000 * 0.08 + 1);
    }
  });

  it('net trade delta per account = 0 (no new cash)', () => {
    const r = rebalance(LOCKED_POS_ACCOUNTS, BASE_LOCKED_POSITIONS, ZERO_TOL_STRATEGY);
    expect(near(accountSum(r.trades, 'schwab'), 0, 2)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'),    0, 2)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),   0, 2)).toBe(true);
  });

  it('projectedWeights reach targets despite locked positions (immovable correction)', () => {
    // Regression: without the immovable subtraction in step 5, locked FSKAX ($259k)
    // caused cap sub-classes to be over-bought. projectedWeights would exceed targets
    // by the locked fraction (~25.9% of $1M total), pushing e.g. US_LARGE_CAP
    // to ~56% instead of the 38.5% target.
    const r = rebalance(LOCKED_POS_ACCOUNTS, BASE_LOCKED_POSITIONS, ZERO_TOL_STRATEGY);
    const tol = 0.02; // allow 2% rounding slack
    expect(Math.abs(r.projectedWeights.US_LARGE_CAP - ZERO_TOL_STRATEGY.targets.US_LARGE_CAP)).toBeLessThan(tol);
    expect(Math.abs(r.projectedWeights.US_MID_CAP   - ZERO_TOL_STRATEGY.targets.US_MID_CAP  )).toBeLessThan(tol);
    expect(Math.abs(r.projectedWeights.US_SMALL_CAP - ZERO_TOL_STRATEGY.targets.US_SMALL_CAP)).toBeLessThan(tol);
    expect(Math.abs(r.projectedWeights.FIXED_INCOME  - ZERO_TOL_STRATEGY.targets.FIXED_INCOME )).toBeLessThan(tol);
  });

  it('locked account holdings are also treated as immovable', () => {
    // A fully-locked account's INTL position must not cause the unlocked accounts
    // to over-buy INTL. projectedWeights[DEVELOPED_INTL] should equal the target.
    const accts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE',         newCash: 200_000 },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA', locked: true },
      { id: 'k401',   name: '401k',   institution: 'Empower',  type: 'FOUR_OH_ONE_K',   newCash: 500_000 },
    ];
    // IRA holds $100k of INTL (locked account â€” immovable). Household = $800k.
    // DEVELOPED_INTL target = 17% â†’ $136k total; $100k already locked in IRA.
    // Trades should only buy $36k of INTL, not $136k.
    const positions: Position[] = [
      { accountId: 'ira', ticker: 'FZILX', marketValue: 100_000 },
    ];
    const strategy = {
      ...ZERO_TOL_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.5, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0.17, EMERGING_INTL: 0, FIXED_INCOME: 0.25, ALTERNATIVES: 0.08, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
    };
    const r = rebalance(accts, positions, strategy);
    // Without the fix: projected DEVELOPED_INTL â‰ˆ 17% + 100k/800k = 29.5%.
    // With the fix: projected DEVELOPED_INTL â‰ˆ 17%.
    expect(Math.abs(r.projectedWeights.DEVELOPED_INTL - 0.17)).toBeLessThan(0.02);
    expect(near(accountSum(r.trades, 'schwab'), 200_000, 5)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),   500_000, 5)).toBe(true);
  });
});

// â”€â”€â”€ concentrateClasses â€” fill designated account first â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('Goal 9: concentrateClasses â€” fill designated account first', () => {
  // Two IRAs: Roth IRA concentrates ALTERNATIVES.
  // The default strategy spreads ALTERNATIVES proportionally across all TA accounts;
  // with concentrateClasses the Roth must absorb as much as its capacity allows first.
  const CONCENTRATE_ACCOUNTS: Account[] = [
    { id: 'schwab',   name: 'Schwab',       institution: 'Schwab',   type: 'TAXABLE',         newCash: 200_000 },
    { id: 'trad_ira', name: 'Trad IRA',     institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 150_000 },
    { id: 'roth',     name: 'Roth IRA',     institution: 'Fidelity', type: 'ROTH_IRA',         newCash: 150_000,
      concentrateClasses: ['ALTERNATIVES'] as AssetClass[] },
    { id: 'k401',     name: 'Empower 401k', institution: 'Empower',  type: 'FOUR_OH_ONE_K',   newCash: 500_000 },
  ];

  it('all ALTERNATIVES go to Roth IRA when it has sufficient capacity', () => {
    const r = rebalance(CONCENTRATE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    // ALTERNATIVES target = 2.5% Ã— $1M = $25k. Roth has $150k capacity â†’ absorbs all of it.
    expect(tradeFor(r.trades, 'roth',     'ALTERNATIVES')?.deltaUsd).toBeCloseTo(25_000, 0);
    expect(tradeFor(r.trades, 'trad_ira', 'ALTERNATIVES')).toBeUndefined();
    expect(tradeFor(r.trades, 'k401',     'ALTERNATIVES')).toBeUndefined();
  });

  it('spills to other TA accounts when Roth IRA capacity is exhausted', () => {
    const SMALL_ROTH: Account[] = [
      { id: 'schwab',   name: 'Schwab',   institution: 'Schwab',   type: 'TAXABLE',         newCash: 200_000 },
      { id: 'trad_ira', name: 'Trad IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 795_000 },
      { id: 'roth',     name: 'Roth IRA', institution: 'Fidelity', type: 'ROTH_IRA',         newCash:   5_000,
        concentrateClasses: ['ALTERNATIVES'] as AssetClass[] },
    ];
    const r = rebalance(SMALL_ROTH, NO_POSITIONS, ZERO_TOL_STRATEGY);
    // Roth has $5k â€” fills with ALTERNATIVES first, then capacity is gone.
    expect(tradeFor(r.trades, 'roth', 'ALTERNATIVES')?.deltaUsd).toBeCloseTo(5_000, 0);
    // Remaining $20k of ALTERNATIVES spills to trad IRA.
    expect(tradeFor(r.trades, 'trad_ira', 'ALTERNATIVES')?.deltaUsd).toBeCloseTo(20_000, 0);
  });

  it('each account trade sum matches its capacity', () => {
    const r = rebalance(CONCENTRATE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(near(accountSum(r.trades, 'schwab'),   200_000)).toBe(true);
    expect(near(accountSum(r.trades, 'trad_ira'), 150_000)).toBe(true);
    expect(near(accountSum(r.trades, 'roth'),     150_000)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),     500_000)).toBe(true);
  });
});

// â”€â”€â”€ allowedAssetClasses â€” explicit class whitelist â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('Goal 2: allowedAssetClasses â€” explicit class whitelist', () => {
  const EXPLICIT_CONSTRAINED: Account[] = [
    { id: 'schwab', name: 'Schwab',    institution: 'Schwab',   type: 'TAXABLE',         newCash: 200_000 },
    { id: 'ira',    name: 'Trad IRA',  institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 300_000 },
    {
      id: 'k401', name: 'Empower 401k', institution: 'Empower', type: 'FOUR_OH_ONE_K', newCash: 500_000,
      // Direct class whitelist â€” same effective constraint as the availableTickers test
      // but expressed without a ticker list.
      allowedAssetClasses: [
        'US_LARGE_CAP', 'US_MID_CAP', 'US_SMALL_CAP',
        'DEVELOPED_INTL', 'EMERGING_INTL', 'FIXED_INCOME', 'CASH',
      ] as AssetClass[],
    },
  ];

  it('401k receives no ALTERNATIVES when excluded via allowedAssetClasses', () => {
    const r = rebalance(EXPLICIT_CONSTRAINED, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(tradeFor(r.trades, 'k401', 'ALTERNATIVES')).toBeUndefined();
  });

  it('all $25k ALTERNATIVES go to IRA', () => {
    const r = rebalance(EXPLICIT_CONSTRAINED, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(tradeFor(r.trades, 'ira', 'ALTERNATIVES')?.deltaUsd).toBeCloseTo(25_000, 0);
  });

  it('each account trade sum still matches its capacity', () => {
    const r = rebalance(EXPLICIT_CONSTRAINED, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(near(accountSum(r.trades, 'schwab'), 200_000)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'),    300_000)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),   500_000)).toBe(true);
  });

  it('allowedAssetClasses takes precedence over availableTickers', () => {
    // availableTickers includes GLD (â†’ ALTERNATIVES), but allowedAssetClasses overrides it.
    const accts: Account[] = [{
      id: 'ira', name: 'IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 500_000,
      availableTickers: ['GLD'],
      allowedAssetClasses: ['US_LARGE_CAP'] as AssetClass[],
    }];
    const r = rebalance(accts, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(tradeFor(r.trades, 'ira', 'ALTERNATIVES')).toBeUndefined();
    expect(tradeFor(r.trades, 'ira', 'US_LARGE_CAP')).toBeDefined();
  });
});

// â”€â”€â”€ per-account net-zero when NO_ELIGIBLE_ACCOUNT fires â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// An account restricted to one asset class must not produce surplus-cash trades
// (net-negative) when the offsetting class has no eligible home anywhere.

describe('Goal 3: per-account net-zero â€” NO_ELIGIBLE_ACCOUNT with restricted account', () => {
  // Roth holds US_LARGE_CAP; target shifts 50% to FIXED_INCOME.
  // Roth's allowedAssetClasses excludes FI â†’ NO_ELIGIBLE_ACCOUNT fires.
  // Before the step-7.5 fix, Roth would receive a sell-only trade for $50k LC
  // with no intra-account buy to absorb it (net = âˆ’$50k, surplus cash).
  // After the fix, the gap is returned to LC so net = 0 and no trade is emitted.
  const RESTRICTED_ROTH: Account[] = [
    {
      id: 'roth', name: 'Roth IRA', institution: 'Fidelity', type: 'ROTH_IRA',
      allowedAssetClasses: ['US_LARGE_CAP'] as AssetClass[],
    },
  ];
  const ROTH_POSITIONS: Position[] = [
    { accountId: 'roth', ticker: 'FXAIX', marketValue: 100_000 },
  ];
  const HALF_LC_HALF_FI = {
    ...DEFAULT_STRATEGY,
    targets: { ...ZERO_TARGETS,
      US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.5, US_MID_CAP: 0, US_SMALL_CAP: 0,
      DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.5, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
    },
    toleranceAbs: 0,
  };

  it('net trade delta for restricted account is 0, not âˆ’$50k', () => {
    const r = rebalance(RESTRICTED_ROTH, ROTH_POSITIONS, HALF_LC_HALF_FI);
    expect(near(accountSum(r.trades, 'roth'), 0, 1)).toBe(true);
  });

  it('NO_ELIGIBLE_ACCOUNT flag is still emitted for the unplaceable class', () => {
    const r = rebalance(RESTRICTED_ROTH, ROTH_POSITIONS, HALF_LC_HALF_FI);
    expect(r.flags.some(f => f.kind === 'NO_ELIGIBLE_ACCOUNT')).toBe(true);
  });

  it('account with full capacity access still rebalances when paired with restricted account', () => {
    // Add an unrestricted taxable account that CAN hold FI.
    // Taxable should sell equity and buy FI (net 0); Roth should have no trades.
    const accts: Account[] = [
      {
        id: 'roth', name: 'Roth IRA', institution: 'Fidelity', type: 'ROTH_IRA',
        allowedAssetClasses: ['US_LARGE_CAP'] as AssetClass[],
      },
      { id: 'taxable', name: 'Schwab', institution: 'Schwab', type: 'TAXABLE' },
    ];
    const positions: Position[] = [
      { accountId: 'roth',    ticker: 'FXAIX', marketValue: 100_000 },
      { accountId: 'taxable', ticker: 'FXAIX', marketValue: 100_000 },
    ];
    const r = rebalance(accts, positions, HALF_LC_HALF_FI);
    expect(near(accountSum(r.trades, 'roth'),    0, 1)).toBe(true);
    expect(near(accountSum(r.trades, 'taxable'), 0, 1)).toBe(true);
  });
});

// â”€â”€â”€ TAXABLE_SALE flag â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('Goal 7: TAXABLE_SALE flag', () => {
  // Start with more FI than target in taxable â†’ engine must sell some.
  const OVER_FI_POSITIONS: Position[] = [
    { accountId: 'schwab', ticker: 'MUNY',  marketValue: 300_000 },  // $100k over target
    { accountId: 'ira',    ticker: 'FZROX', marketValue: 215_625 },
    { accountId: 'ira',    ticker: 'FZILX', marketValue:  63_750 },
    { accountId: 'ira',    ticker: 'FPADX', marketValue:  11_250 },
    { accountId: 'ira',    ticker: 'GLD',   marketValue:   9_375 },
    { accountId: 'k401',   ticker: 'FSKAX', marketValue: 259_375 },
    { accountId: 'k401',   ticker: 'VXUS',  marketValue: 106_250 },
    { accountId: 'k401',   ticker: 'VWO',   marketValue:  18_750 },
    { accountId: 'k401',   ticker: 'GLD',   marketValue:  15_625 },
  ];

  it('emits TAXABLE_SALE when a sell lands in a taxable account', () => {
    const strategy = { ...DEFAULT_STRATEGY, toleranceAbs: 0 };
    const r = rebalance(ACCOUNTS_NO_CASH, OVER_FI_POSITIONS, strategy);
    const flag = r.flags.find(f => f.kind === 'TAXABLE_SALE');
    expect(flag).toBeDefined();
    expect(flag?.kind === 'TAXABLE_SALE' && flag.accountId).toBe('schwab');
    expect(flag?.kind === 'TAXABLE_SALE' && flag.assetClass).toBe('FIXED_INCOME');
  });

  it('does not emit TAXABLE_SALE for a cash position reduced in a taxable account (issue #56)', () => {
    const accounts: Account[] = [
      { id: 'taxable', name: 'Taxable', institution: 'X', type: 'TAXABLE' },
      { id: 'ira',     name: 'IRA',     institution: 'X', type: 'TRADITIONAL_IRA' },
    ];
    // CASH target is 0 → engine must sell the SPAXX position.
    const positions: Position[] = [
      { accountId: 'taxable', ticker: 'SPAXX', marketValue:  20_000 },
      { accountId: 'ira',     ticker: 'BND',   marketValue: 200_000 },
      { accountId: 'ira',     ticker: 'VOO',   marketValue: 780_000 },
    ];
    const r = rebalance(accounts, positions, ZERO_TOL_STRATEGY);
    const cashSell = r.trades.find(t => t.assetClass === 'CASH' && t.deltaUsd < 0);
    expect(cashSell).toBeDefined();
    expect(r.flags.some(f => f.kind === 'TAXABLE_SALE' && f.assetClass === 'CASH')).toBe(false);
  });
});

// â”€â”€â”€ step 8.5 â€” post-minTradeUsd balance correction â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// When minTradeUsd filtering drops a trade on one side of the ledger but not the
// other, the per-account net would become nonzero. Step 8.5 absorbs the residual
// into the largest kept trade on the imbalanced side.

describe('Goal 3: step 8.5 â€” minTradeUsd balance correction', () => {
  // Single account; $75k existing positions (no new cash).
  // LC is over-weight, FI is under-weight, ALT is slightly over-weight.
  // With minTradeUsd = $10 000, the ALT sell ($1 250) is filtered out.
  // Before correction: net = âˆ’$17 500 + $18 750 = +$1 250 (surplus buy).
  // After correction:  FI buy shrunk to $17 500; net = 0.
  const SINGLE_ACCT: Account[] = [
    { id: 'ira', name: 'IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
  ];
  const POSITIONS_75K: Position[] = [
    { accountId: 'ira', ticker: 'FXAIX', marketValue: 55_000 },  // US_LARGE_CAP
    { accountId: 'ira', ticker: 'MUNY',  marketValue: 15_000 },  // FIXED_INCOME
    { accountId: 'ira', ticker: 'GLD',   marketValue:  5_000 },  // ALTERNATIVES
  ];
  // Household = $75k; targets: 50% LC, 45% FI, 5% ALT â†’ $37 500, $33 750, $3 750.
  // LC delta = âˆ’$17 500 (sell, survives).
  // FI delta = +$18 750 (buy, survives).
  // ALT delta = âˆ’$1 250 (sell, filtered by $10 000).
  const HIGH_MIN_TRADE_STRATEGY = {
    ...DEFAULT_STRATEGY,
    targets: { ...ZERO_TARGETS,
      US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.50, US_MID_CAP: 0, US_SMALL_CAP: 0,
      DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.45, ALTERNATIVES: 0.05, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
    },
    toleranceAbs: 0,
    minTradeUsd: 10_000,
  };

  it('net trade delta is 0 after correction despite asymmetric filtering', () => {
    const r = rebalance(SINGLE_ACCT, POSITIONS_75K, HIGH_MIN_TRADE_STRATEGY);
    expect(near(accountSum(r.trades, 'ira'), 0, 1)).toBe(true);
  });

  it('the filtered-out class has no trade', () => {
    const r = rebalance(SINGLE_ACCT, POSITIONS_75K, HIGH_MIN_TRADE_STRATEGY);
    // ALT sell is only âˆ’$1 250, below the $10 000 minTradeUsd.
    expect(tradeFor(r.trades, 'ira', 'ALTERNATIVES')).toBeUndefined();
  });

  it('surviving buy is shrunk to absorb the gap left by the dropped sell', () => {
    const r = rebalance(SINGLE_ACCT, POSITIONS_75K, HIGH_MIN_TRADE_STRATEGY);
    const fiBuy = tradeFor(r.trades, 'ira', 'FIXED_INCOME');
    expect(fiBuy).toBeDefined();
    // FI buy should be $17 500 (= $18 750 âˆ’ $1 250 residual), not $18 750.
    expect(fiBuy!.deltaUsd).toBeCloseTo(17_500, -2);
  });

  it('net = newCash (not zero) when the account has a contribution', () => {
    const accts: Account[] = [
      { id: 'ira', name: 'IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 5_000 },
    ];
    const r = rebalance(accts, POSITIONS_75K, HIGH_MIN_TRADE_STRATEGY);
    // Net should equal newCash ($5 000), not zero.
    expect(near(accountSum(r.trades, 'ira'), 5_000, 100)).toBe(true);
  });
});

// â”€â”€â”€ freeCash â€” household-level free cash distribution â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('Goal 4: freeCash â€” household-level cash distribution', () => {
  // Two deposit-eligible accounts: $200k taxable, $300k IRA.
  const ACCOUNTS_NO_CASH_ELIGIBLE: Account[] = [
    { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE',         },
    { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA', },
  ];
  const POSITIONS_TWO_ACCOUNTS: Position[] = [
    { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
    { accountId: 'ira',    ticker: 'FZROX', marketValue: 300_000 },
  ];

  it('concentrates freeCash into the largest-capacity account (#37)', () => {
    // ira ($300k) has more capacity than schwab ($200k), so all $50k of free cash
    // lands in ira; schwab receives none. Concentrate-then-spill minimizes the
    // number of accounts touched rather than spreading the cash pro-rata.
    const r = rebalance(ACCOUNTS_NO_CASH_ELIGIBLE, POSITIONS_TWO_ACCOUNTS, ZERO_TOL_STRATEGY, {}, {}, 50_000);
    expect(near(accountSum(r.trades, 'ira'),    50_000, 100)).toBe(true);
    expect(near(accountSum(r.trades, 'schwab'), 0,      100)).toBe(true);
  });

  it('householdValue includes freeCash', () => {
    const r = rebalance(ACCOUNTS_NO_CASH_ELIGIBLE, POSITIONS_TWO_ACCOUNTS, ZERO_TOL_STRATEGY, {}, {}, 50_000);
    expect(r.householdValue).toBeCloseTo(550_000, 0);
  });

  it('freeCash=0 is a no-op (backward compatible)', () => {
    const withZero    = rebalance(ACCOUNTS_NO_CASH_ELIGIBLE, POSITIONS_TWO_ACCOUNTS, ZERO_TOL_STRATEGY, {}, {}, 0);
    const withDefault = rebalance(ACCOUNTS_NO_CASH_ELIGIBLE, POSITIONS_TWO_ACCOUNTS, ZERO_TOL_STRATEGY);
    expect(withZero.trades).toEqual(withDefault.trades);
    expect(withZero.householdValue).toBe(withDefault.householdValue);
  });

  it('account with acceptsDeposits=false receives no freeCash share', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE' },
      { id: 'roth',   name: 'Roth',   institution: 'Fidelity', type: 'ROTH_IRA', acceptsDeposits: false },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
      { accountId: 'roth',   ticker: 'FZROX', marketValue: 200_000 },
    ];
    // freeCash $20k â€” only schwab is eligible.
    const r = rebalance(accounts, positions, ZERO_TOL_STRATEGY, {}, {}, 20_000);
    // schwab gets all $20k; roth net = 0.
    expect(near(accountSum(r.trades, 'schwab'), 20_000, 100)).toBe(true);
    expect(near(accountSum(r.trades, 'roth'),   0, 100)).toBe(true);
  });

  it('freeCash stacks with per-account newCash', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE',         newCash: 5_000 },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 5_000 },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
      { accountId: 'ira',    ticker: 'FZROX', marketValue: 300_000 },
    ];
    // freeCash $50k concentrates into the larger account (ira): ira net = $5k own
    // + $50k = $55k; schwab keeps just its own $5k.
    const r = rebalance(accounts, positions, ZERO_TOL_STRATEGY, {}, {}, 50_000);
    expect(near(accountSum(r.trades, 'schwab'), 5_000,  100)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'),    55_000, 100)).toBe(true);
  });

  it('emits EXCESS_CASH flag when all accounts are ineligible', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE',  acceptsDeposits: false },
      { id: 'roth',   name: 'Roth',   institution: 'Fidelity', type: 'ROTH_IRA', locked: true },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
      { accountId: 'roth',   ticker: 'FZROX', marketValue: 300_000 },
    ];
    const r = rebalance(accounts, positions, ZERO_TOL_STRATEGY, {}, {}, 10_000);
    const flag = r.flags.find(f => f.kind === 'EXCESS_CASH');
    expect(flag).toBeDefined();
    expect(flag?.kind === 'EXCESS_CASH' && flag.amountUsd).toBe(10_000);
  });

  it('concentrates into the first account by id when all eligible accounts are zero value (greenfield)', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE'         },
      { id: 'roth',   name: 'Roth',   institution: 'Fidelity', type: 'ROTH_IRA'        },
    ];
    // Both accounts have zero value, so capacity ties and the id tie-break decides:
    // 'roth' < 'schwab', so all $20k concentrates into roth (deterministic).
    const r = rebalance(accounts, NO_POSITIONS, ZERO_TOL_STRATEGY, {}, {}, 20_000);
    expect(near(accountSum(r.trades, 'roth'),   20_000, 100)).toBe(true);
    expect(near(accountSum(r.trades, 'schwab'), 0,      100)).toBe(true);
  });

  it('spills to additional accounts only when a deposit cap forces it, touching fewer accounts than pro-rata (#37)', () => {
    // ira ($300k) is largest. Without a cap, $50k all lands in ira (one account).
    // With a $30k cap on ira, $30k fills ira and the remaining $20k spills to schwab.
    const uncapped = rebalance(ACCOUNTS_NO_CASH_ELIGIBLE, POSITIONS_TWO_ACCOUNTS, ZERO_TOL_STRATEGY, {}, {}, 50_000);
    const fundedUncapped = ['schwab', 'ira'].filter(id => Math.abs(accountSum(uncapped.trades, id)) > 1);
    expect(fundedUncapped).toEqual(['ira']); // a single account touched

    const capped: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE'         },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA', depositLimitUsd: 30_000 },
    ];
    const r = rebalance(capped, POSITIONS_TWO_ACCOUNTS, ZERO_TOL_STRATEGY, {}, {}, 50_000);
    expect(near(accountSum(r.trades, 'ira'),    30_000, 100)).toBe(true);
    expect(near(accountSum(r.trades, 'schwab'), 20_000, 100)).toBe(true);
  });

  it('caps a limited account at depositLimitUsd; remainder spills to the unlimited account', () => {
    // schwab $200k (unlimited), roth $300k (limited to $10k). Pro-rata would send
    // roth 60% = $30k, but its cap clamps it to $10k; the remaining $40k goes to schwab.
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE'  },
      { id: 'roth',   name: 'Roth',   institution: 'Fidelity', type: 'ROTH_IRA', depositLimitUsd: 10_000 },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
      { accountId: 'roth',   ticker: 'FZROX', marketValue: 300_000 },
    ];
    const r = rebalance(accounts, positions, ZERO_TOL_STRATEGY, {}, {}, 50_000);
    expect(near(accountSum(r.trades, 'roth'),   10_000, 100)).toBe(true);
    expect(near(accountSum(r.trades, 'schwab'), 40_000, 100)).toBe(true);
    expect(r.flags.some(f => f.kind === 'EXCESS_CASH')).toBe(false);
  });

  it('emits EXCESS_CASH for free cash exceeding the sum of all caps', () => {
    // Both accounts limited: schwab $5k, roth $8k â†’ $13k total capacity. $20k free
    // cash leaves $7k un-allocatable.
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE',  depositLimitUsd: 5_000 },
      { id: 'roth',   name: 'Roth',   institution: 'Fidelity', type: 'ROTH_IRA', depositLimitUsd: 8_000 },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
      { accountId: 'roth',   ticker: 'FZROX', marketValue: 300_000 },
    ];
    const r = rebalance(accounts, positions, ZERO_TOL_STRATEGY, {}, {}, 20_000);
    expect(near(accountSum(r.trades, 'schwab'), 5_000, 100)).toBe(true);
    expect(near(accountSum(r.trades, 'roth'),   8_000, 100)).toBe(true);
    const flag = r.flags.find(f => f.kind === 'EXCESS_CASH');
    expect(flag).toBeDefined();
    expect(flag?.kind === 'EXCESS_CASH' && near(flag.amountUsd, 7_000, 1)).toBe(true);
  });

  it('deploys per-account newCash in full regardless of the deposit cap', () => {
    // roth has a tight $1k free-cash cap but $9k of its own newCash. The cap governs
    // only household free-cash routing â€” the $9k must still deploy in full.
    const accounts: Account[] = [
      { id: 'roth', name: 'Roth', institution: 'Fidelity', type: 'ROTH_IRA', newCash: 9_000, depositLimitUsd: 1_000 },
    ];
    const positions: Position[] = [
      { accountId: 'roth', ticker: 'FZROX', marketValue: 300_000 },
    ];
    const r = rebalance(accounts, positions, ZERO_TOL_STRATEGY, {}, {}, 0);
    expect(near(accountSum(r.trades, 'roth'), 9_000, 100)).toBe(true);
  });

  it('treats depositLimitUsd === 0 as closed', () => {
    // roth capped at $0 is functionally closed â†’ all free cash goes to schwab.
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE'  },
      { id: 'roth',   name: 'Roth',   institution: 'Fidelity', type: 'ROTH_IRA', depositLimitUsd: 0 },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
      { accountId: 'roth',   ticker: 'FZROX', marketValue: 300_000 },
    ];
    const r = rebalance(accounts, positions, ZERO_TOL_STRATEGY, {}, {}, 20_000);
    expect(near(accountSum(r.trades, 'schwab'), 20_000, 100)).toBe(true);
    expect(near(accountSum(r.trades, 'roth'),   0, 100)).toBe(true);
  });
});

// â”€â”€â”€ plannedWithdrawal â€” drawdown / spending mode (issue #14) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

describe('Goal 11: account-count minimization â€” concentrate-then-spill (backlog #17)', () => {
  // â”€â”€ single-account fill â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // 401k ($500k) and IRA ($300k) are both TAX_ADVANTAGED.  ALTERNATIVES target
  // is $25k â€” easily fits inside either account alone.  The engine should send
  // it entirely to the larger account (401k) and leave IRA untouched for ALTS.
  it('small ALTERNATIVES sleeve fits in one account â€” IRA receives no ALTS', () => {
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(tradeFor(r.trades, 'k401', 'ALTERNATIVES')?.deltaUsd).toBeCloseTo(25_000, 0);
    expect(tradeFor(r.trades, 'ira',  'ALTERNATIVES')).toBeUndefined();
  });

  // â”€â”€ per-account balance still preserved â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  it('account totals still match newCash after concentrate-then-spill', () => {
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(near(accountSum(r.trades, 'schwab'), 200_000)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'),    300_000)).toBe(true);
    expect(near(accountSum(r.trades, 'k401'),   500_000)).toBe(true);
  });

  // â”€â”€ spill fires when single account is insufficient â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // US_LARGE_CAP target ($385k) > 401k remaining capacity after prior fills,
  // so it spills to IRA.  Verify that the two accounts together receive the
  // full LC target and the capacity invariant holds.
  it('US_LARGE_CAP spills to IRA after k401 is partially filled', () => {
    const r = rebalance(BASE_ACCOUNTS, NO_POSITIONS, ZERO_TOL_STRATEGY);
    const k401Lc = tradeFor(r.trades, 'k401', 'US_LARGE_CAP')?.deltaUsd ?? 0;
    const iraLc  = tradeFor(r.trades, 'ira',  'US_LARGE_CAP')?.deltaUsd ?? 0;
    // Combined LC allocation must equal the target ($385k scaled to free capacity).
    // (greenfield â‡’ scale = 1, total = $385k)
    expect(near(k401Lc + iraLc, 385_000, 2)).toBe(true);
    // IRA receives the larger LC share: by the time LC is placed, k401 has already
    // absorbed ALTS + EMINTL + DEVINTL ($225k), leaving it with $275k â€” less than
    // IRA's untouched $300k â€” so IRA is filled first and gets the bulk of LC.
    expect(iraLc).toBeGreaterThan(k401Lc);
  });

  // â”€â”€ three TA accounts â€” fills cascade from largest to smallest â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  it('three TA accounts: ALTS fills largest first, never touches smallest', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab',  institution: 'Schwab',   type: 'TAXABLE',         newCash: 200_000 },
      { id: 'big',    name: 'Big IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 600_000 },
      { id: 'mid',    name: 'Mid 401', institution: 'Empower',  type: 'FOUR_OH_ONE_K',   newCash: 150_000 },
      { id: 'tiny',   name: 'Tiny Roth', institution: 'Fidelity', type: 'ROTH_IRA',       newCash:  50_000 },
    ];
    // ALTS target = 2.5% Ã— $1M = $25k.  big IRA ($600k) absorbs it all.
    // Pin ALTS to the broad tax-advantaged bucket so this exercises capacity ordering
    // (Goal 11), not the issue-#89 asset-location default (which prefers the Roth).
    const strategy: Strategy = {
      ...ZERO_TOL_STRATEGY,
      placement: { ...ZERO_TOL_STRATEGY.placement, ALTERNATIVES: ['TAX_ADVANTAGED'] },
    };
    const r = rebalance(accounts, NO_POSITIONS, strategy);
    expect(tradeFor(r.trades, 'big',  'ALTERNATIVES')?.deltaUsd).toBeCloseTo(25_000, 0);
    expect(tradeFor(r.trades, 'mid',  'ALTERNATIVES')).toBeUndefined();
    expect(tradeFor(r.trades, 'tiny', 'ALTERNATIVES')).toBeUndefined();
    // Balance invariants.
    expect(near(accountSum(r.trades, 'big'),  600_000)).toBe(true);
    expect(near(accountSum(r.trades, 'mid'),  150_000)).toBe(true);
    expect(near(accountSum(r.trades, 'tiny'),  50_000)).toBe(true);
  });

  // â”€â”€ concentrateClasses accounts still get priority within their group â”€â”€â”€â”€â”€â”€
  // This verifies that the existing concentrateClasses feature interacts
  // correctly with the new concentrate-then-spill logic: a designated account
  // still wins even if a larger non-designated account exists.
  it('concentrateClasses account takes ALTS before a larger plain account', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab',       institution: 'Schwab',   type: 'TAXABLE',         newCash: 200_000 },
      { id: 'big',    name: 'Big IRA',      institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 700_000 },
      { id: 'roth',   name: 'Roth IRA',     institution: 'Fidelity', type: 'ROTH_IRA',         newCash: 100_000,
        concentrateClasses: ['ALTERNATIVES'] as AssetClass[] },
    ];
    // ALTS target = $25k.  Roth (smaller, $100k) is the concentrate account and
    // wins over big IRA ($700k).
    const r = rebalance(accounts, NO_POSITIONS, ZERO_TOL_STRATEGY);
    expect(tradeFor(r.trades, 'roth', 'ALTERNATIVES')?.deltaUsd).toBeCloseTo(25_000, 0);
    expect(tradeFor(r.trades, 'big',  'ALTERNATIVES')).toBeUndefined();
    // Balance invariants.
    expect(near(accountSum(r.trades, 'big'),  700_000)).toBe(true);
    expect(near(accountSum(r.trades, 'roth'), 100_000)).toBe(true);
  });
});

// â”€â”€â”€ backlog #16 â€” trade-count minimization (post-placement consolidation) â”€â”€â”€â”€
//
// After all trades are balanced, the engine greedily drops small trades whose
// removal (plus a compensating adjustment to the opposite-sign partner trade in
// the same account) keeps every asset-class projected weight within toleranceAbs.

// Shared helper: assert every OOT class projects within strategy.toleranceAbs,
// and that no PROJECTED_OFF_TARGET flags were emitted.
function assertAllOnTarget(
  r: ReturnType<typeof rebalance>,
  strategy: { targets: Record<AssetClass, number>; toleranceAbs: number },
) {
  const tol = strategy.toleranceAbs + 0.001; // tiny rounding buffer
  for (const ac of ALL_ASSET_CLASSES) {
    const tgt = strategy.targets[ac] ?? 0;
    // Only check OOT classes â€” within-tolerance classes intentionally stay at current.
    const isWithinTolNow =
      Math.abs(r.currentWeights[ac] - tgt) <= strategy.toleranceAbs;
    if (isWithinTolNow) continue;
    expect(
      Math.abs(r.projectedWeights[ac] - tgt),
      `${ac}: projected ${(r.projectedWeights[ac] * 100).toFixed(2)}% should be within ` +
      `${(strategy.toleranceAbs * 100).toFixed(1)}% of target ${(tgt * 100).toFixed(2)}%`,
    ).toBeLessThanOrEqual(tol);
  }
  expect(
    r.flags.filter(f => f.kind === 'PROJECTED_OFF_TARGET'),
    'expected no PROJECTED_OFF_TARGET flags',
  ).toHaveLength(0);
}

describe('Goal 4: post-trade accuracy â€” stress scenarios', () => {
  // â”€â”€ S1: large single-class imbalance, 3 unconstrained accounts â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Portfolio holds only SPY (US Large Cap). Every other class needs to be bought
  // from scratch. Verifies the full household rebalance reaches every target.
  it('S1: large single-class imbalance â€” all OOT classes reach target', () => {
    const accts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE'         },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
      { id: 'k401',   name: '401k',   institution: 'Empower',  type: 'FOUR_OH_ONE_K'   },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'FXAIX', marketValue: 200_000 },
      { accountId: 'ira',    ticker: 'FXAIX', marketValue: 400_000 },
      { accountId: 'k401',   ticker: 'FXAIX', marketValue: 400_000 },
    ];
    const strategy = { ...ZERO_TOL_STRATEGY, toleranceAbs: 0.01 };
    assertAllOnTarget(rebalance(accts, positions, strategy), strategy);
  });

  // â”€â”€ S2: multi-class drift across 5 accounts â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // Each account holds exactly one asset class that is not its preferred home.
  // Full rebalance must correctly swap assets across account boundaries.
  it('S2: multi-class drift across 5 accounts â€” all OOT classes within 1% after trades', () => {
    const accts: Account[] = [
      { id: 't1', name: 'Taxable 1', institution: 'Schwab',   type: 'TAXABLE'         },
      { id: 't2', name: 'Taxable 2', institution: 'Fidelity', type: 'TAXABLE'         },
      { id: 'ir', name: 'Trad IRA',  institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
      { id: 'ro', name: 'Roth IRA',  institution: 'Fidelity', type: 'ROTH_IRA'        },
      { id: 'k4', name: '401k',      institution: 'Empower',  type: 'FOUR_OH_ONE_K'   },
    ];
    const positions: Position[] = [
      // Taxable: heavy equity (wrong bucket) and no fixed income
      { accountId: 't1', ticker: 'FXAIX', marketValue: 120_000 },  // LC
      { accountId: 't2', ticker: 'FXAIX', marketValue:  80_000 },  // LC
      // TA accounts: all US Large Cap, need redistribution to intl + alts + FI
      { accountId: 'ir', ticker: 'FXAIX', marketValue: 280_000 },
      { accountId: 'ro', ticker: 'FXAIX', marketValue: 120_000 },
      { accountId: 'k4', ticker: 'FXAIX', marketValue: 400_000 },
    ];
    const strategy = { ...ZERO_TOL_STRATEGY, toleranceAbs: 0.01 };
    assertAllOnTarget(rebalance(accts, positions, strategy), strategy);
  });

  // â”€â”€ S3: greenfield with spillover â€” targets still met despite non-preferred placement
  it('S3: placement spillover (taxable > FI target) â€” no PROJECTED_OFF_TARGET', () => {
    // Taxable = 30% of household, FI target = 20% â†’ equities spill into taxable, but all class targets are still reachable.
    const accts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE',         newCash: 300_000 },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 300_000 },
      { id: 'k401',   name: '401k',   institution: 'Empower',  type: 'FOUR_OH_ONE_K',   newCash: 400_000 },
    ];
    const strategy = { ...ZERO_TOL_STRATEGY, toleranceAbs: 0.01 };
    const r = rebalance(accts, NO_POSITIONS, strategy);
    assertAllOnTarget(r, strategy);
  });

  // â”€â”€ S4: NO_ELIGIBLE_ACCOUNT â†’ PROJECTED_OFF_TARGET fires for constrained class
  it('S4: NO_ELIGIBLE_ACCOUNT â€” PROJECTED_OFF_TARGET fires for the blocked class', () => {
    // Single IRA that explicitly excludes ALTERNATIVES.
    // ALTERNATIVES (target 8%) cannot be placed anywhere â†’ NO_ELIGIBLE_ACCOUNT.
    // Step 7.5 gap-fill then redistributes the unplaceable $80k back to the
    // account's existing OOT holdings (LC, DEVINTL, FI) proportionally to keep
    // the account balanced. Those classes end up above their own targets too, so
    // PROJECTED_OFF_TARGET fires for all affected classes â€” not just ALTS.
    const accts: Account[] = [{
      id: 'ira', name: 'IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA',
      allowedAssetClasses: ['US_LARGE_CAP', 'DEVELOPED_INTL', 'FIXED_INCOME'] as AssetClass[],
    }];
    const positions: Position[] = [
      { accountId: 'ira', ticker: 'FXAIX', marketValue: 600_000 },  // LC
      { accountId: 'ira', ticker: 'FZILX', marketValue: 200_000 },  // DEVINTL
      { accountId: 'ira', ticker: 'MUNY',  marketValue: 200_000 },  // FI
    ];
    const strategy = {
      ...ZERO_TOL_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.55, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0.25, EMERGING_INTL: 0, FIXED_INCOME: 0.12, ALTERNATIVES: 0.08, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
    };
    const r = rebalance(accts, positions, strategy);

    // ALTS is the primary constrained class.
    expect(r.flags.some(f => f.kind === 'NO_ELIGIBLE_ACCOUNT' && f.assetClass === 'ALTERNATIVES')).toBe(true);
    expect(r.flags.some(f => f.kind === 'PROJECTED_OFF_TARGET' && f.assetClass === 'ALTERNATIVES')).toBe(true);

    // Every PROJECTED_OFF_TARGET flag must be accurate: the stated projectedWeight
    // must match what the engine actually computed, and the deviation must genuinely
    // exceed toleranceAbs (no false positives).
    for (const flag of r.flags.filter(f => f.kind === 'PROJECTED_OFF_TARGET')) {
      if (flag.kind !== 'PROJECTED_OFF_TARGET') continue;
      expect(flag.projectedWeight).toBeCloseTo(r.projectedWeights[flag.assetClass], 6);
      expect(Math.abs(flag.projectedWeight - flag.targetWeight)).toBeGreaterThan(strategy.toleranceAbs);
    }

    // Classes with no PROJECTED_OFF_TARGET flag must be within tolerance.
    for (const ac of ALL_ASSET_CLASSES) {
      const tgt = strategy.targets[ac] ?? 0;
      const hasPOT = r.flags.some(f => f.kind === 'PROJECTED_OFF_TARGET' && f.assetClass === ac);
      const withinNow = Math.abs(r.currentWeights[ac] - tgt) <= strategy.toleranceAbs;
      if (!hasPOT && !withinNow) {
        expect(Math.abs(r.projectedWeights[ac] - tgt)).toBeLessThanOrEqual(strategy.toleranceAbs + 0.001);
      }
    }
  });

  // â”€â”€ S5: locked position below target â€” must reach target (regression for fix) â”€
  it('S5: locked position below target â€” projected reaches target, no PROJECTED_OFF_TARGET', () => {
    // IRA holds $60k of DEVINTL locked + $540k of LC. Taxable has $200k FI.
    // DEVINTL target 20% of $800k = $160k. $60k is locked; engine must buy $100k more.
    // Old bug: engine would over-buy DEVINTL by the locked amount ($60k), giving 27.5% not 20%.
    const accts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE'         },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
      { accountId: 'ira',    ticker: 'FZILX', marketValue:  60_000, locked: true },
      { accountId: 'ira',    ticker: 'FXAIX', marketValue: 540_000 },
    ];
    const strategy = {
      ...ZERO_TOL_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.55, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0.20, EMERGING_INTL: 0, FIXED_INCOME: 0.20, ALTERNATIVES: 0.05, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
    };
    assertAllOnTarget(rebalance(accts, positions, strategy), strategy);
  });

  // â”€â”€ S6: locked position exceeds target â†’ PROJECTED_OFF_TARGET fires â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  it('S6: locked position above target â€” PROJECTED_OFF_TARGET fires for that class', () => {
    // IRA has $250k DEVINTL locked (25% of $1M). Target is 10%. Cannot reduce.
    // After trades: DEVINTL projected â‰¥ 25% >> 10% target.
    const accts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE'         },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
      { id: 'k401',   name: '401k',   institution: 'Empower',  type: 'FOUR_OH_ONE_K'   },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
      { accountId: 'ira',    ticker: 'FZILX', marketValue: 250_000, locked: true },  // DEVINTL, locked
      { accountId: 'ira',    ticker: 'FXAIX', marketValue: 250_000 },
      { accountId: 'k401',   ticker: 'FXAIX', marketValue: 300_000 },
    ];
    const strategy = {
      ...ZERO_TOL_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.50, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0.10, EMERGING_INTL: 0, FIXED_INCOME: 0.25, ALTERNATIVES: 0.15, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
    };
    const r = rebalance(accts, positions, strategy);

    const devFlag = r.flags.find(
      f => f.kind === 'PROJECTED_OFF_TARGET' && f.assetClass === 'DEVELOPED_INTL',
    );
    expect(devFlag).toBeDefined();
    // Projected must be above target (locked enforces a floor above target).
    expect(r.projectedWeights.DEVELOPED_INTL).toBeGreaterThan(0.10);
    // The flag captures the actual projected and target values.
    if (devFlag?.kind === 'PROJECTED_OFF_TARGET') {
      expect(devFlag.projectedWeight).toBeCloseTo(r.projectedWeights.DEVELOPED_INTL, 4);
      expect(devFlag.targetWeight).toBe(0.10);
    }
  });

  // -- S7: minTradeUsd larger than the needed trade -> drift tolerated, no flag -----
  it('S7: minTradeUsd larger than the needed trade -- residual drift is tolerated, no PROJECTED_OFF_TARGET', () => {
    // $10k portfolio; LC needs a $500 sell, FI a $500 buy. minTradeUsd = $1000, so
    // both trades fall below the threshold and are filtered out. Because the user has
    // opted out of trades smaller than $1000, the residual <$1000 drift is not
    // actionable and is tolerated rather than flagged (issue #57). |50% - 55%| = 5%
    // exceeds the 0% tolerance band, but the $500 dollar gap is below minTradeUsd.
    const accts: Account[] = [
      { id: 'ira', name: 'IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
    ];
    const positions: Position[] = [
      { accountId: 'ira', ticker: 'FXAIX', marketValue: 5_500 },  // LC -- 55%, target 50%
      { accountId: 'ira', ticker: 'MUNY',  marketValue: 4_500 },  // FI -- 45%, target 50%
    ];
    const strategy = {
      ...ZERO_TOL_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.5, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.5, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
      toleranceAbs: 0,
      minTradeUsd: 1_000,  // $500 trades are filtered out
    };
    const r = rebalance(accts, positions, strategy);
    expect(r.trades).toHaveLength(0);  // both trades suppressed
    // The drift each class would need to close ($500) is below minTradeUsd, so the
    // engine cannot act on it and does not flag it.
    expect(r.flags.filter(f => f.kind === 'PROJECTED_OFF_TARGET')).toHaveLength(0);
  });

  // â”€â”€ S8: locked account â€” unlocked accounts reach target, locked stays put â”€â”€â”€â”€â”€
  it('S8: locked account â€” unlocked accounts trade to target; locked account untouched', () => {
    // IRA is locked (whole account). 401k and taxable handle all trades.
    // IRA's holdings still count in household weights but create no trades.
    const accts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE',         newCash: 200_000 },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA', locked: true },
      { id: 'k401',   name: '401k',   institution: 'Empower',  type: 'FOUR_OH_ONE_K',   newCash: 500_000 },
    ];
    const positions: Position[] = [
      // Locked IRA holds a fixed-income slug that skews the household baseline.
      { accountId: 'ira', ticker: 'MUNY', marketValue: 150_000 },
    ];
    const strategy = { ...ZERO_TOL_STRATEGY, toleranceAbs: 0.01 };
    const r = rebalance(accts, positions, strategy);

    // No trades for the locked account.
    expect(r.trades.filter(t => t.accountId === 'ira')).toHaveLength(0);
    // Projected weights must account for the locked IRA FI position being immovable.
    // Given it's locked below its target portion, the unlocked accounts compensate.
    // All unconstrained OOT classes should be within 1% after trades.
    for (const ac of ALL_ASSET_CLASSES) {
      const withinNow = Math.abs(r.currentWeights[ac] - strategy.targets[ac]) <= strategy.toleranceAbs;
      if (withinNow) continue;
      expect(
        Math.abs(r.projectedWeights[ac] - strategy.targets[ac]),
        `${ac} projected off target`,
      ).toBeLessThanOrEqual(strategy.toleranceAbs + 0.001);
    }
    expect(r.flags.filter(f => f.kind === 'PROJECTED_OFF_TARGET')).toHaveLength(0);
  });

  // â”€â”€ S9: PROJECTED_OFF_TARGET values are accurate â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  it('S9: PROJECTED_OFF_TARGET carries correct projectedWeight and targetWeight', () => {
    // Reproduce S4 minimal case; verify flag fields round-trip correctly.
    const accts: Account[] = [{
      id: 'ira', name: 'IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA',
      allowedAssetClasses: ['US_LARGE_CAP', 'FIXED_INCOME'] as AssetClass[],
    }];
    const positions: Position[] = [
      { accountId: 'ira', ticker: 'FXAIX', marketValue: 800_000 },
      { accountId: 'ira', ticker: 'MUNY',  marketValue: 200_000 },
    ];
    const strategy = {
      ...ZERO_TOL_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.7, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.2, ALTERNATIVES: 0.1, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
    };
    const r = rebalance(accts, positions, strategy);
    const flag = r.flags.find(
      f => f.kind === 'PROJECTED_OFF_TARGET' && f.assetClass === 'ALTERNATIVES',
    );
    expect(flag).toBeDefined();
    if (flag?.kind === 'PROJECTED_OFF_TARGET') {
      expect(flag.projectedWeight).toBeCloseTo(r.projectedWeights.ALTERNATIVES, 6);
      expect(flag.targetWeight).toBe(0.1);
      // Projected must be below target (can't buy ALTS â€” below target, not above).
      expect(flag.projectedWeight).toBeLessThan(flag.targetWeight);
    }
  });
});

// â”€â”€â”€ "No preference" placement (issue #21) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// An empty bucket list for a class means it has no required home. The greedy fill
// places it wherever capacity is largest, across any account type, and treats those
// placements as intentional â€” no PLACEMENT_SPILLOVER is emitted. A no-preference
// class is the least constrained, so it is placed *after* classes with a required
// home.

describe('Goal 6: no-preference placement â€” empty bucket list', () => {
  it('places a no-preference class by capacity, largest account first, with no spillover flag', () => {
    // LC has no preference; taxable ($700k) is larger than the IRA ($300k).
    // Under a normal TAX_ADVANTAGED-first rule, LC would fill the IRA first and the
    // $700k taxable portion would be flagged as spillover. With no preference, the
    // largest account is simply filled first and nothing is flagged.
    const accts: Account[] = [
      { id: 'taxable', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE',         newCash: 700_000 },
      { id: 'ira',     name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 300_000 },
    ];
    const strategy = {
      ...DEFAULT_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 1.0, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
      placement: { ...DEFAULT_STRATEGY.placement, US_LARGE_CAP: [] },
      toleranceAbs: 0,
      minTradeUsd: 0,
    };
    const r = rebalance(accts, NO_POSITIONS, strategy);

    expect(tradeFor(r.trades, 'taxable', 'US_LARGE_CAP')?.deltaUsd).toBeCloseTo(700_000, 0);
    expect(tradeFor(r.trades, 'ira',     'US_LARGE_CAP')?.deltaUsd).toBeCloseTo(300_000, 0);
    expect(r.flags.filter(f => f.kind === 'PLACEMENT_SPILLOVER')).toHaveLength(0);
  });

  it('a no-preference class is placed after classes with a required home', () => {
    // FI is restricted to TAXABLE; LC has no preference. Both target 50% of $1M.
    // Correct order places FI first (it claims the only taxable account), leaving the
    // IRA for LC. If LC (no preference, largest-first) were placed first it would grab
    // the taxable account and strand FI with no eligible home.
    const accts: Account[] = [
      { id: 'taxable', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE',         newCash: 500_000 },
      { id: 'ira',     name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA', newCash: 500_000 },
    ];
    const strategy: Strategy = {
      ...DEFAULT_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 0.5, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0.5, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
      placement: { ...DEFAULT_STRATEGY.placement, FIXED_INCOME: ['TAXABLE'], US_LARGE_CAP: [] },
      toleranceAbs: 0,
      minTradeUsd: 0,
    };
    const r = rebalance(accts, NO_POSITIONS, strategy);

    expect(tradeFor(r.trades, 'taxable', 'FIXED_INCOME')?.deltaUsd).toBeCloseTo(500_000, 0);
    expect(tradeFor(r.trades, 'ira',     'US_LARGE_CAP')?.deltaUsd).toBeCloseTo(500_000, 0);
    expect(r.flags.filter(f => f.kind === 'NO_ELIGIBLE_ACCOUNT')).toHaveLength(0);
    expect(r.flags.filter(f => f.kind === 'PLACEMENT_SPILLOVER')).toHaveLength(0);
  });

  it('still emits NO_ELIGIBLE_ACCOUNT when a no-preference class cannot be placed anywhere', () => {
    // The only account restricts itself to FIXED_INCOME, so a no-preference LC target
    // has nowhere to land. Relaxing the placement preference does not relax the hard
    // per-account eligibility constraint.
    const accts: Account[] = [{
      id: 'ira', name: 'IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA',
      newCash: 100_000, allowedAssetClasses: ['FIXED_INCOME'] as AssetClass[],
    }];
    const strategy = {
      ...DEFAULT_STRATEGY,
      targets: { ...ZERO_TARGETS,
        US_TOTAL_MARKET: 0, US_LARGE_CAP: 1.0, US_MID_CAP: 0, US_SMALL_CAP: 0,
        DEVELOPED_INTL: 0, EMERGING_INTL: 0, FIXED_INCOME: 0, ALTERNATIVES: 0, CRYPTO: 0, PRECIOUS_METALS: 0, CASH: 0,
      },
      placement: { ...DEFAULT_STRATEGY.placement, US_LARGE_CAP: [] },
      toleranceAbs: 0,
      minTradeUsd: 0,
    };
    const r = rebalance(accts, NO_POSITIONS, strategy);

    const flag = r.flags.find(f => f.kind === 'NO_ELIGIBLE_ACCOUNT' && f.assetClass === 'US_LARGE_CAP');
    expect(flag).toBeDefined();
    expect(flag?.kind === 'NO_ELIGIBLE_ACCOUNT' && flag.amountUsd).toBeCloseTo(100_000, 0);
  });
});

// â”€â”€â”€ Contribution-first funding summary (issue #3) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
