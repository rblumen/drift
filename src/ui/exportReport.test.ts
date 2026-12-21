import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import type { Account, Position, AssetClass, PlacementTarget, Flag } from '../engine/types';
import { ALL_ASSET_CLASSES } from '../engine/types';
import { DEFAULT_STRATEGY } from '../engine/strategy';
import { rebalance } from '../engine/rebalance';
import { resolveTradeVehicles } from '../engine/resolve';
import { makeClassifier } from '../engine/classify';
import { zeroByClass } from '../engine/utils';
import { buildHtml } from './exportReport';
import { FLAG_DISPLAY_ORDER } from './flagOrder';

// ─── helpers ──────────────────────────────────────────────────────────────────

const classify = makeClassifier();
const FIXED_NOW = new Date(2027, 0, 15, 9, 30); // Jan 15, 2027, 9:30am — deterministic for snapshot-ish assertions.

const ZERO_TARGETS = zeroByClass();

function fillPlacement(
  overrides: Partial<Record<AssetClass, PlacementTarget[]>>,
): Record<AssetClass, PlacementTarget[]> {
  const base = Object.fromEntries(
    ALL_ASSET_CLASSES.map(ac => [ac, ['TAX_ADVANTAGED', 'TAXABLE'] as PlacementTarget[]]),
  ) as Record<AssetClass, PlacementTarget[]>;
  return { ...base, ...overrides };
}

// Zero-tolerance strategy so small drifts always produce trades in test fixtures,
// mirroring the pattern in rebalance.test.ts.
const ZERO_TOL_STRATEGY = { ...DEFAULT_STRATEGY, toleranceAbs: 0, minTradeUsd: 1 };

/** Runs the full engine + resolver pipeline used by the real app before handing
 *  off to exportReport, and returns everything buildHtml needs. */
function runScenario(
  accounts: Account[],
  positions: Position[],
  strategy = ZERO_TOL_STRATEGY,
  freeCash = 0,
  plannedWithdrawal = 0,
) {
  const result = rebalance(accounts, positions, strategy, {}, {}, freeCash, plannedWithdrawal);
  const resolvedTrades = resolveTradeVehicles(result.trades, positions, {}, classify, strategy.targets);
  return { result, resolvedTrades };
}

// ─── Scenario A: a household that needs real trades (buys + sells + taxable sale) ──

const SCHWAB: Account = { id: 'schwab', name: 'Schwab Brokerage', institution: 'Schwab', type: 'TAXABLE' };
const IRA: Account = { id: 'ira', name: 'Fidelity Trad IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA' };

const DRIFTED_ACCOUNTS: Account[] = [SCHWAB, IRA];

// Schwab holds too much equity (should be muni bonds per default placement);
// IRA holds an equity fund that's now overweight vs. target, needing a sell + buy.
const DRIFTED_POSITIONS: Position[] = [
  { accountId: 'schwab', ticker: 'FXAIX', marketValue: 200_000 }, // US_LARGE_CAP, taxable → taxable sale on rebalance
  { accountId: 'ira', ticker: 'FSKAX', marketValue: 300_000 },    // US_TOTAL_MARKET blended fund
  { accountId: 'ira', ticker: 'FZILX', marketValue: 50_000 },     // DEVELOPED_INTL
];

const SIMPLE_STRATEGY = {
  ...ZERO_TOL_STRATEGY,
  targets: {
    ...ZERO_TARGETS,
    US_LARGE_CAP: 0.30,
    DEVELOPED_INTL: 0.20,
    FIXED_INCOME: 0.50,
  },
  placement: fillPlacement({
    FIXED_INCOME: ['TAXABLE'],
    US_LARGE_CAP: ['TAX_ADVANTAGED', 'TAXABLE'],
    DEVELOPED_INTL: ['TAX_ADVANTAGED', 'TAXABLE'],
  }),
};

describe('exportReport buildHtml — trade scenario', () => {
  const { result, resolvedTrades } = runScenario(DRIFTED_ACCOUNTS, DRIFTED_POSITIONS, SIMPLE_STRATEGY);

  it('produces well-formed HTML with a title and doctype', () => {
    const html = buildHtml(result, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toMatch(/^<!DOCTYPE html>/);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('</html>');
    expect(html).toContain('Portfolio Rebalance Report');
  });

  it('includes the household value formatted via fmtUsd', () => {
    const html = buildHtml(result, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('$550,000');
  });

  it('includes the generation date and version tag', () => {
    const html = buildHtml(result, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('January 15, 2027');
    expect(html).toContain(__BUILD_VERSION__); // the exact build: "dev (sha)" under test
    expect(__BUILD_VERSION__).toMatch(/^dev( \([0-9a-f]{7}\))?$/);
  });

  it('lists both account names and institutions', () => {
    const html = buildHtml(result, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('Schwab Brokerage');
    expect(html).toContain('Fidelity Trad IRA');
    expect(html).toContain('Schwab');
    expect(html).toContain('Fidelity');
  });

  it('renders a BUY badge for buy trades and a SELL badge for sell trades', () => {
    const html = buildHtml(result, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    const hasBuy = resolvedTrades.some(t => t.deltaUsd > 0);
    const hasSell = resolvedTrades.some(t => t.deltaUsd < 0);
    expect(hasBuy).toBe(true);
    expect(hasSell).toBe(true);
    expect(html).toContain('>BUY<');
    expect(html).toContain('>SELL<');
  });

  it('flags a taxable sale with the warning marker on the FXAIX sell', () => {
    const html = buildHtml(result, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    const taxableSellExists = resolvedTrades.some(
      t => t.accountId === 'schwab' && t.deltaUsd < 0,
    );
    expect(taxableSellExists).toBe(true);
    expect(html).toContain('taxable sale');
  });

  it('emits a TAXABLE_SALE flag entry in the flags section', () => {
    const hasTaxableSaleFlag = result.flags.some(f => f.kind === 'TAXABLE_SALE');
    expect(hasTaxableSaleFlag).toBe(true);
    const html = buildHtml(result, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('Taxable sale:');
  });

  it('shows the "Trade sheet" heading when trades exist (#438)', () => {
    const html = buildHtml(result, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('<h2>Trade sheet</h2>');
    expect(html).not.toContain('Recommended Trades');
    expect(html).not.toContain('Portfolio is within tolerance — no trades needed.');
  });

  it('renders the household allocation table with current/target/drift columns', () => {
    const html = buildHtml(result, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('Household Allocation');
    expect(html).toContain('Current');
    expect(html).toContain('Target');
    expect(html).toContain('Drift');
    expect(html).toContain('After Trades');
  });

  it('renders each ticker held in monospace with its asset class label', () => {
    const html = buildHtml(result, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('FXAIX');
  });

  it('formats trade deltas with the +/− delta convention', () => {
    const html = buildHtml(result, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    // fmtDelta prefixes buys with '+' and sells with the unicode minus '−'.
    expect(html).toMatch(/[+−]\$[\d,]+/);
  });
});

// ─── Scenario B: within-tolerance household (no trades) ─────────────────────

describe('exportReport buildHtml — no-trades scenario', () => {
  const ON_TARGET_ACCOUNTS: Account[] = [SCHWAB];
  const ON_TARGET_POSITIONS: Position[] = [
    { accountId: 'schwab', ticker: 'MUNY', marketValue: 100_000 },
  ];
  const ALL_FI_STRATEGY = {
    ...DEFAULT_STRATEGY, // default (non-zero) tolerance — this position is exactly on target
    targets: { ...ZERO_TARGETS, FIXED_INCOME: 1.0 },
    placement: fillPlacement({ FIXED_INCOME: ['TAXABLE'] }),
  };
  const { result, resolvedTrades } = runScenario(ON_TARGET_ACCOUNTS, ON_TARGET_POSITIONS, ALL_FI_STRATEGY);

  it('produces zero trades', () => {
    expect(result.trades).toHaveLength(0);
    expect(resolvedTrades).toHaveLength(0);
  });

  it('renders the "within tolerance" banner instead of a trade list', () => {
    const html = buildHtml(result, ON_TARGET_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('Portfolio is within tolerance — no trades needed.');
    expect(html).toContain('Account Allocations'); // heading swaps when there are no trades
  });

  it('shows the "no trades required" note in the per-account section', () => {
    const html = buildHtml(result, ON_TARGET_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('Within tolerance — no trades required.');
  });

  it('does not render any BUY/SELL badges', () => {
    const html = buildHtml(result, ON_TARGET_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).not.toContain('>BUY<');
    expect(html).not.toContain('>SELL<');
  });

  it('does not emit any flags section content', () => {
    expect(result.flags.filter(f => f.kind !== 'WITHIN_TOLERANCE')).toHaveLength(0);
  });
});

// ─── Scenario C: sell-only household (drawdown / withdrawal) ────────────────

describe('exportReport buildHtml — sell-only / withdrawal scenario', () => {
  const WD_ACCOUNTS: Account[] = [
    { id: 'schwab', name: 'Schwab Brokerage', institution: 'Schwab', type: 'TAXABLE' },
  ];
  const WD_POSITIONS: Position[] = [
    { accountId: 'schwab', ticker: 'MUNY', marketValue: 100_000 },
  ];
  const WD_STRATEGY = {
    ...ZERO_TOL_STRATEGY,
    targets: { ...ZERO_TARGETS, FIXED_INCOME: 1.0 },
    placement: fillPlacement({ FIXED_INCOME: ['TAXABLE'] }),
  };
  const { result, resolvedTrades } = runScenario(WD_ACCOUNTS, WD_POSITIONS, WD_STRATEGY, 0, 20_000);

  it('raises the planned withdrawal entirely via sells (no buys)', () => {
    expect(result.trades.length).toBeGreaterThan(0);
    expect(result.trades.every(t => t.deltaUsd <= 0)).toBe(true);
  });

  it('renders the spending / withdrawal plan section with the raised amount', () => {
    const html = buildHtml(result, WD_ACCOUNTS, resolvedTrades, 0, 20_000, FIXED_NOW);
    expect(html).toContain('Spending / withdrawal plan');
    expect(html).toContain('$20,000 planned');
  });

  it('shows only SELL badges, never BUY', () => {
    const html = buildHtml(result, WD_ACCOUNTS, resolvedTrades, 0, 20_000, FIXED_NOW);
    expect(html).toContain('>SELL<');
    expect(html).not.toContain('>BUY<');
  });
});

// ─── Scenario D: cash deployment + free cash distribution ───────────────────

describe('exportReport buildHtml — free cash deployment', () => {
  const CASH_ACCOUNTS: Account[] = [
    { id: 'schwab', name: 'Schwab Brokerage', institution: 'Schwab', type: 'TAXABLE' },
    { id: 'ira', name: 'Fidelity Trad IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA', depositLimitUsd: 7_000 },
  ];
  const CASH_POSITIONS: Position[] = [
    { accountId: 'schwab', ticker: 'MUNY', marketValue: 50_000 },
    { accountId: 'ira', ticker: 'FSKAX', marketValue: 50_000 },
  ];
  const CASH_STRATEGY = {
    ...ZERO_TOL_STRATEGY,
    targets: { ...ZERO_TARGETS, FIXED_INCOME: 0.5, US_TOTAL_MARKET: 0.5 },
    placement: fillPlacement({ FIXED_INCOME: ['TAXABLE'], US_TOTAL_MARKET: ['TAX_ADVANTAGED', 'TAXABLE'] }),
  };
  const { result, resolvedTrades } = runScenario(CASH_ACCOUNTS, CASH_POSITIONS, CASH_STRATEGY, 10_000, 0);

  it('renders the cash deployment section with the free-cash total', () => {
    const html = buildHtml(result, CASH_ACCOUNTS, resolvedTrades, 10_000, 0, FIXED_NOW);
    expect(html).toContain('Cash deployment');
    expect(html).toContain('$10,000 household free cash distributed to deposit-eligible accounts');
  });

  it('shows a deposit-limited badge for the account with a depositLimitUsd', () => {
    const html = buildHtml(result, CASH_ACCOUNTS, resolvedTrades, 10_000, 0, FIXED_NOW);
    expect(html).toContain('$7,000 cap');
  });
});

// ─── Scenario E: locked account renders a lock badge and is excluded from trades ──

describe('exportReport buildHtml — locked account', () => {
  const LOCKED_ACCOUNTS: Account[] = [
    { id: 'schwab', name: 'Schwab Brokerage', institution: 'Schwab', type: 'TAXABLE' },
    { id: 'locked-ira', name: 'Legacy IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA', locked: true },
  ];
  const LOCKED_POSITIONS: Position[] = [
    { accountId: 'schwab', ticker: 'MUNY', marketValue: 100_000 },
    { accountId: 'locked-ira', ticker: 'FSKAX', marketValue: 100_000 },
  ];
  const LOCKED_STRATEGY = {
    ...ZERO_TOL_STRATEGY,
    targets: { ...ZERO_TARGETS, FIXED_INCOME: 0.5, US_TOTAL_MARKET: 0.5 },
    placement: fillPlacement({ FIXED_INCOME: ['TAXABLE'], US_TOTAL_MARKET: ['TAX_ADVANTAGED', 'TAXABLE'] }),
  };
  const { result, resolvedTrades } = runScenario(LOCKED_ACCOUNTS, LOCKED_POSITIONS, LOCKED_STRATEGY);

  it('never routes a trade to the locked account', () => {
    expect(resolvedTrades.some(t => t.accountId === 'locked-ira')).toBe(false);
  });

  it('renders the locked badge in the account section', () => {
    const html = buildHtml(result, LOCKED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('Legacy IRA');
    expect(html).toContain('locked');
  });
});

// ─── Scenario G: HTML escaping of untrusted-ish strings ─────────────────────

describe('exportReport buildHtml — HTML escaping', () => {
  const XSS_ACCOUNTS: Account[] = [
    { id: 'schwab', name: 'Schwab <script>alert(1)</script> & "Co"', institution: 'Schwab', type: 'TAXABLE' },
  ];
  const XSS_POSITIONS: Position[] = [
    { accountId: 'schwab', ticker: 'MUNY', marketValue: 100_000 },
  ];
  const XSS_STRATEGY = {
    ...ZERO_TOL_STRATEGY,
    targets: { ...ZERO_TARGETS, FIXED_INCOME: 1.0 },
    placement: fillPlacement({ FIXED_INCOME: ['TAXABLE'] }),
  };
  const { result, resolvedTrades } = runScenario(XSS_ACCOUNTS, XSS_POSITIONS, XSS_STRATEGY);

  it('escapes angle brackets and ampersands in account names', () => {
    const html = buildHtml(result, XSS_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&amp;');
    expect(html).toContain('&quot;Co&quot;');
  });

  it('escapes an unmapped-ticker holding name in the UNMAPPED_HOLDING flag', () => {
    const unmappedAccounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab', type: 'TAXABLE' },
    ];
    const unmappedPositions: Position[] = [
      { accountId: 'schwab', ticker: '<WEIRD&TICKER>', marketValue: 1_000 },
    ];
    const { result: r2, resolvedTrades: rt2 } = runScenario(unmappedAccounts, unmappedPositions, XSS_STRATEGY);
    expect(r2.flags.some(f => f.kind === 'UNMAPPED_HOLDING')).toBe(true);
    const html = buildHtml(r2, unmappedAccounts, rt2, 0, 0, FIXED_NOW);
    expect(html).toContain('&lt;WEIRD&amp;TICKER&gt;');
    expect(html).not.toContain('<WEIRD&TICKER>');
  });
});

// ─── Scenario H: empty household (no accounts, no positions) ────────────────

describe('exportReport buildHtml — empty household edge case', () => {
  it('does not throw and still emits a valid HTML document', () => {
    const { result, resolvedTrades } = runScenario([], [], ZERO_TOL_STRATEGY);
    const html = buildHtml(result, [], resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('$0');
    expect(resolvedTrades).toHaveLength(0);
  });
});

// ─── Scenario I: locked accounts must not produce empty Cash/Withdrawal cards
// (issue #165 — render condition and row builder disagreed about which accounts
// to include, so a locked-only newCash/rmdDueUsd rendered a header with no rows) ──

describe('exportReport buildHtml — locked-only cash/withdrawal sources (issue #165)', () => {
  const FI_ONLY_STRATEGY = {
    ...ZERO_TOL_STRATEGY,
    targets: { ...ZERO_TARGETS, FIXED_INCOME: 1.0 },
    placement: fillPlacement({ FIXED_INCOME: ['TAXABLE'] }),
  };

  it('does not render a Cash deployment card when only a locked account has newCash', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab Brokerage', institution: 'Schwab', type: 'TAXABLE' },
      { id: 'locked-ira', name: 'Legacy IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA', locked: true, newCash: 5_000 },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY', marketValue: 100_000 },
      { accountId: 'locked-ira', ticker: 'FSKAX', marketValue: 50_000 },
    ];
    const { result, resolvedTrades } = runScenario(accounts, positions, FI_ONLY_STRATEGY);
    const html = buildHtml(result, accounts, resolvedTrades, 0, 0, FIXED_NOW);
    // Note: an HTML comment placeholder `<!-- Cash deployment -->` is always emitted
    // as a template marker, so assert on the actual card header markup, not the raw title text.
    expect(html).not.toContain('<span>Cash deployment</span>');
  });

  it('does not render a Spending / withdrawal plan card when only a locked account has rmdDueUsd', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab Brokerage', institution: 'Schwab', type: 'TAXABLE' },
      { id: 'locked-ira', name: 'Legacy IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA', locked: true, rmdDueUsd: 5_000 },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY', marketValue: 100_000 },
      { accountId: 'locked-ira', ticker: 'FSKAX', marketValue: 50_000 },
    ];
    const { result, resolvedTrades } = runScenario(accounts, positions, FI_ONLY_STRATEGY);
    const html = buildHtml(result, accounts, resolvedTrades, 0, 0, FIXED_NOW);
    // Note: an HTML comment placeholder `<!-- Spending / withdrawal plan -->` is always
    // emitted as a template marker, so assert on the actual card header markup.
    expect(html).not.toContain('<span>Spending / withdrawal plan</span>');
  });

  it('renders Cash deployment with only the unlocked row when locked and unlocked accounts both have newCash', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab Brokerage', institution: 'Schwab', type: 'TAXABLE', newCash: 10_000 },
      { id: 'locked-ira', name: 'Legacy IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA', locked: true, newCash: 5_000 },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY', marketValue: 100_000 },
      { accountId: 'locked-ira', ticker: 'FSKAX', marketValue: 50_000 },
    ];
    const { result, resolvedTrades } = runScenario(accounts, positions, FI_ONLY_STRATEGY);
    const html = buildHtml(result, accounts, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('<span>Cash deployment</span>');
    // Locked accounts still appear elsewhere in the report (per-account section), so
    // scope the "no locked row" check to just the Cash deployment card's own markup.
    const cashSection = html.slice(html.indexOf('<span>Cash deployment</span>'), html.indexOf('<!-- Spending / withdrawal plan -->'));
    expect(cashSection).toContain('Schwab Brokerage');
    expect(cashSection).not.toContain('Legacy IRA');
  });

  it('renders Spending / withdrawal plan with only the unlocked row when locked and unlocked accounts both have rmdDueUsd', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab Brokerage', institution: 'Schwab', type: 'TAXABLE', rmdDueUsd: 3_000 },
      { id: 'locked-ira', name: 'Legacy IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA', locked: true, rmdDueUsd: 5_000 },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY', marketValue: 100_000 },
      { accountId: 'locked-ira', ticker: 'FSKAX', marketValue: 50_000 },
    ];
    const { result, resolvedTrades } = runScenario(accounts, positions, FI_ONLY_STRATEGY);
    const html = buildHtml(result, accounts, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html).toContain('<span>Spending / withdrawal plan</span>');
    // Locked accounts still appear elsewhere in the report (per-account section), so
    // scope the "no locked row" check to just the withdrawal card's own markup.
    const wdSection = html.slice(html.indexOf('<span>Spending / withdrawal plan</span>'), html.indexOf('<!-- Allocation table -->'));
    expect(wdSection).toContain('Schwab Brokerage');
    expect(wdSection).not.toContain('Legacy IRA');
  });
});

// ─── Every advisory flag the Results tab shows is in the report (issue #306) ──

describe('exportReport buildHtml — flag coverage (issue #306)', () => {
  const { result, resolvedTrades } = runScenario(DRIFTED_ACCOUNTS, DRIFTED_POSITIONS, SIMPLE_STRATEGY);

  // One sample per listed kind. Typed as Record so a new Flag kind that is not
  // added here fails type-check; the tests below then fail if it is not rendered.
  const SAMPLES: Record<(typeof FLAG_DISPLAY_ORDER)[number], Flag> = {
    ENGINE_CHECK_FAILED: { kind: 'ENGINE_CHECK_FAILED', check: 'DRIFT_WORSE', currentDrift: 0.1, projectedDrift: 0.2 },
    WASH_SALE_RISK: { kind: 'WASH_SALE_RISK', taxableAccountId: 'schwab', assetClass: 'US_LARGE_CAP', buyAccountId: 'ira' },
    EXCESS_CASH: { kind: 'EXCESS_CASH', amountUsd: 1000 },
    WITHDRAWAL_SHORTFALL: { kind: 'WITHDRAWAL_SHORTFALL', amountUsd: 1000 },
    NO_ELIGIBLE_ACCOUNT: { kind: 'NO_ELIGIBLE_ACCOUNT', assetClass: 'US_LARGE_CAP', amountUsd: 1000 },
    PROJECTED_OFF_TARGET: { kind: 'PROJECTED_OFF_TARGET', assetClass: 'US_LARGE_CAP', projectedWeight: 0.4, targetWeight: 0.3 },
    FIVE_TWENTY_NINE_REBALANCE_LIMIT: { kind: 'FIVE_TWENTY_NINE_REBALANCE_LIMIT', accountIds: ['ira'] },
    UNMAPPED_HOLDING: { kind: 'UNMAPPED_HOLDING', ticker: 'ZZZZ' },
    TAXABLE_REBALANCE_AVOIDABLE: { kind: 'TAXABLE_REBALANCE_AVOIDABLE', accountId: 'schwab', assetClass: 'US_LARGE_CAP', amountUsd: 1000 },
    TAXABLE_SALE: { kind: 'TAXABLE_SALE', accountId: 'schwab', assetClass: 'US_LARGE_CAP', amountUsd: 1000 },
    BLEND_WEIGHTS_OFF: { kind: 'BLEND_WEIGHTS_OFF', ticker: 'FSKAX', weightSum: 0.8 },
    BLENDED_FUND_OVERSELL: { kind: 'BLENDED_FUND_OVERSELL', accountId: 'ira', ticker: 'FSKAX', assetClass: 'US_LARGE_CAP', amountUsd: 1000 },
    BLENDED_FUND_SOLD: { kind: 'BLENDED_FUND_SOLD', accountId: 'ira', ticker: 'FSKAX', amountUsd: 1000 },
    BLENDED_FUND_BOUGHT: { kind: 'BLENDED_FUND_BOUGHT', accountId: 'ira', ticker: 'FSKAX', amountUsd: 1000 },
    PLACEMENT_SPILLOVER: { kind: 'PLACEMENT_SPILLOVER', assetClass: 'US_LARGE_CAP', bucket: 'TAXABLE', amountUsd: 1000 },
    MISSING_COST_BASIS: { kind: 'MISSING_COST_BASIS', accountId: 'schwab', ticker: 'FXAIX' },
  };

  function flagBlocks(flags: Flag[]): string[] {
    const html = buildHtml({ ...result, flags }, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    return html.match(/<div class="flag [^"]*">/g) ?? [];
  }

  it.each(FLAG_DISPLAY_ORDER)('renders a %s flag in the report', kind => {
    expect(flagBlocks([SAMPLES[kind]]).length).toBe(1);
  });

  it('renders every kind when all are present', () => {
    const all = (Object.values(SAMPLES) as Flag[]).reverse();
    expect(flagBlocks(all)).toHaveLength(FLAG_DISPLAY_ORDER.length);
  });

  it('groups several wash-sale risks into one block listing each', () => {
    const risks: Flag[] = [
      SAMPLES.WASH_SALE_RISK,
      { kind: 'WASH_SALE_RISK', taxableAccountId: 'schwab', assetClass: 'DEVELOPED_INTL', buyAccountId: 'ira' },
    ];
    const html = buildHtml({ ...result, flags: risks }, DRIFTED_ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
    expect(html.match(/Possible wash sale/g)).toHaveLength(1);
    expect(html.match(/selling in <em>/g)).toHaveLength(2);
  });
});

// ─── Navigation, progress and auto-collapse (#438) ───────────────────────────

describe('exportReport — navigation, progress and auto-collapse (#438)', () => {
  const ACCOUNTS: Account[] = [
    ...DRIFTED_ACCOUNTS,
    { id: 'idle', name: 'Idle Roth', institution: 'Vanguard', type: 'ROTH_IRA', locked: true },
  ];
  const POSITIONS: Position[] = [...DRIFTED_POSITIONS, { accountId: 'idle', ticker: 'FSKAX', marketValue: 10_000 }];
  const { result, resolvedTrades } = runScenario(ACCOUNTS, POSITIONS, SIMPLE_STRATEGY);
  const html = buildHtml(result, ACCOUNTS, resolvedTrades, 0, 0, FIXED_NOW);
  const schwabOrders = resolvedTrades.filter(t => t.accountId === 'schwab').length;

  /** Opens the report with its script running, optionally on top of saved checkbox state. */
  function open(saved: string[] = []) {
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      url: 'http://localhost/',
      beforeParse(window) {
        for (const id of saved) window.localStorage.setItem(`rebalance-2027-01-15-${Math.round(result.householdValue)}:${id}`, '1');
      },
    });
    const doc = dom.window.document;
    const body = (id: string) => doc.getElementById(`body-${id}`)!;
    const tick = (box: HTMLInputElement) => {
      box.checked = !box.checked;
      box.dispatchEvent(new dom.window.Event('change'));
    };
    return { doc, body, tick };
  }

  it('lists every section and account in the side navigation, which is not printed', () => {
    const { doc } = open();
    const nav = doc.querySelector('nav.nav')!;
    expect(nav.classList.contains('no-print')).toBe(true);
    const hrefs = [...nav.querySelectorAll('a')].map(a => a.getAttribute('href'));
    expect(hrefs).toEqual(expect.arrayContaining(['#sec-allocation', '#sec-trades', '#acct-schwab', '#acct-ira', '#acct-idle']));
    for (const href of hrefs) expect(doc.querySelector(href!)).not.toBeNull();
  });

  it('starts an account with no orders collapsed, and accounts with orders open', () => {
    const { body } = open();
    expect(body('idle').style.display).toBe('none');
    expect(body('schwab').style.display).not.toBe('none');
    expect(body('ira').style.display).not.toBe('none');
  });

  it('counts completed orders per account and for the whole trade sheet', () => {
    const { doc, body, tick } = open();
    const all = doc.querySelectorAll('.trade-check').length;
    expect(doc.querySelector('.sheet-label')!.textContent).toBe(`0 of ${all} completed`);
    expect(doc.querySelector('[data-count="body-schwab"]')!.textContent).toBe(`0/${schwabOrders}`);
    expect(doc.querySelector('[data-count="body-idle"]')).toBeNull();

    tick(body('schwab').querySelector<HTMLInputElement>('.trade-check')!);
    expect(doc.querySelector('.sheet-label')!.textContent).toBe(`1 of ${all} completed`);
    expect(doc.querySelectorAll('[data-count="body-schwab"]')[0].textContent).toBe(`1/${schwabOrders}`);
    expect(doc.querySelector('[data-count="all"]')!.textContent).toBe(`1/${all}`);
  });

  it('collapses an account when its last order is ticked, and does not reopen it on untick', () => {
    const { body, tick } = open();
    const boxes = [...body('schwab').querySelectorAll<HTMLInputElement>('.trade-check')];
    boxes.forEach(tick);
    expect(body('schwab').style.display).toBe('none');
    expect(body('ira').style.display).not.toBe('none');
    tick(boxes[0]);
    expect(body('schwab').style.display).toBe('none');
  });

  it('starts an account collapsed when the saved state already completes it', () => {
    const first = open();
    const ids = [...first.body('schwab').querySelectorAll<HTMLInputElement>('.trade-check')].map(b => b.id);
    const { body, doc } = open(ids);
    expect(body('schwab').style.display).toBe('none');
    expect(doc.querySelector('[data-count="body-schwab"]')!.classList.contains('complete')).toBe(true);
  });

  it('opens a collapsed account from its navigation link', () => {
    const { doc, body } = open();
    doc.querySelector<HTMLAnchorElement>('a[href="#acct-idle"]')!.click();
    expect(body('idle').style.display).toBe('block');
  });
});
