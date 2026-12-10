import { describe, it, expect, vi } from 'vitest';
import type { Account, Position, Strategy, AssetClass, RebalanceResult } from './types';
import { DEFAULT_STRATEGY } from './strategy';

// Property check for step 7.8 (#408): across random synthetic households, the
// engine with the unwind step is never worse than without it on anything that
// ranks above Goal 10, and never trades more.

function rng(seed: number) {
  return () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
}
const CLASS_OF: Record<string, AssetClass> = {
  VOO: 'US_LARGE_CAP', VEA: 'DEVELOPED_INTL', VWO: 'EMERGING_INTL', BND: 'FIXED_INCOME',
  IBIT: 'CRYPTO', GLDM: 'PRECIOUS_METALS', VO: 'US_MID_CAP', VNQ: 'REAL_ESTATE',
};
const TICKERS = Object.keys(CLASS_OF);
const TYPES: Account['type'][] = ['TAXABLE', 'ROTH_IRA', 'FOUR_OH_ONE_K', 'TRADITIONAL_IRA', 'HSA'];

function household(seed: number): { accounts: Account[]; positions: Position[]; strategy: Strategy } {
  const r = rng(seed);
  const accounts: Account[] = Array.from({ length: 2 + Math.floor(r() * 4) }, (_, i) => {
    const a: Account = { id: `a${i}`, name: `Account ${i}`, institution: 'Sample', type: TYPES[Math.floor(r() * TYPES.length)] };
    if (r() < 0.2) a.allowedAssetClasses = Object.values(CLASS_OF).filter(() => r() < 0.6);
    return a;
  });
  const positions: Position[] = [];
  for (const a of accounts) {
    for (const ticker of TICKERS) {
      if (r() >= 0.4) continue;
      positions.push({ accountId: a.id, ticker, marketValue: Math.round(1000 + r() * 40000), ...(r() < 0.07 ? { locked: true } : {}) });
    }
  }
  const weights = TICKERS.map(() => (r() < 0.75 ? r() : 0));
  const sum = weights.reduce((a, b) => a + b, 0);
  const targets = Object.fromEntries(Object.keys(DEFAULT_STRATEGY.targets).map(k => [k, 0])) as Strategy['targets'];
  if (sum > 0) TICKERS.forEach((t, i) => { targets[CLASS_OF[t]] = weights[i] / sum; });
  else targets.US_LARGE_CAP = 1;
  const tight = r() < 0.5;
  return { accounts, positions, strategy: { ...DEFAULT_STRATEGY, targets, ...(tight ? { toleranceAbs: 0.01, toleranceRel: 0 } : {}) } };
}

const turnover = (x: RebalanceResult) => x.trades.reduce((s, t) => s + Math.abs(t.deltaUsd), 0);
const taxableSold = (x: RebalanceResult) =>
  x.trades.reduce((s, t) => s + (t.inTaxableAccount && t.deltaUsd < 0 ? -t.deltaUsd : 0), 0);
const count = (x: RebalanceResult, kind: string) => x.flags.filter(f => f.kind === kind).length;

describe('Goal 10: step 7.8 never costs a higher goal (#408)', () => {
  it('holds across 400 random households', async () => {
    const withStep = (await import('./rebalance')).rebalance;
    vi.resetModules();
    vi.doMock('./placement', async orig => ({
      ...(await orig<typeof import('./placement')>()),
      unwindNeutralSwaps: () => {},
    }));
    const withoutStep = (await import('./rebalance')).rebalance;
    vi.doUnmock('./placement');

    let changed = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const { accounts, positions, strategy } = household(seed);
      if (positions.length === 0) continue;
      const a = withStep(accounts, positions, strategy);
      const b = withoutStep(accounts, positions, strategy);
      const label = `seed ${seed}`;
      if (turnover(a) < turnover(b) - 1) changed++;

      expect(turnover(a), `${label}: dollars traded`).toBeLessThanOrEqual(turnover(b) + 1);
      expect(taxableSold(a), `${label}: sold in taxable accounts`).toBeLessThanOrEqual(taxableSold(b) + 1);
      for (const kind of ['ENGINE_CHECK_FAILED', 'PROJECTED_OFF_TARGET', 'NO_ELIGIBLE_ACCOUNT']) {
        expect(count(a, kind), `${label}: ${kind}`).toBeLessThanOrEqual(count(b, kind));
      }
      for (const acct of accounts) {
        const net = (x: RebalanceResult) => x.trades.filter(t => t.accountId === acct.id).reduce((s, t) => s + t.deltaUsd, 0);
        expect(Math.abs(net(a) - net(b)), `${label}: net for ${acct.id}`).toBeLessThanOrEqual(1);
      }
    }
    // The step must actually be doing something in this sample, or the test proves nothing.
    expect(changed).toBeGreaterThan(50);
  });
});
