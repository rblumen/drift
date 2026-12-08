import { describe, it, expect } from 'vitest';
import type { Account, Position, AssetClass, Strategy } from './types';
import { ALL_ASSET_CLASSES } from './types';
import { DEFAULT_STRATEGY } from './strategy';
import { rebalance } from './rebalance';

describe('Reporting: contributionSummary', () => {
  it('is all zeros for an empty portfolio', () => {
    const r = rebalance([], [], DEFAULT_STRATEGY);
    expect(r.contributionSummary).toEqual({ newCashDeployed: 0, buysUsd: 0, sellsUsd: 0, withdrawalRaised: 0 });
  });

  it('counts new contributions as rebalanced-with-new-money', () => {
    const accounts: Account[] = [
      { id: 'a1', name: 'Taxable', institution: 'X', type: 'TAXABLE', newCash: 5_000 },
    ];
    const positions: Position[] = [{ accountId: 'a1', ticker: 'VOO', marketValue: 10_000 }];
    const cs = rebalance(accounts, positions, DEFAULT_STRATEGY).contributionSummary;
    expect(cs.newCashDeployed).toBeGreaterThan(0);
    // buys = sells + newCashDeployed (per-account net flow equals new cash).
    expect(cs.buysUsd).toBeCloseTo(cs.sellsUsd + cs.newCashDeployed, 2);
  });

  it('attributes a no-new-cash rebalance entirely to sales', () => {
    const accounts: Account[] = [
      { id: 'taxable', name: 'Taxable', institution: 'X', type: 'TAXABLE' },
      { id: 'ira',     name: 'IRA',     institution: 'X', type: 'TRADITIONAL_IRA' },
    ];
    const positions: Position[] = [
      { accountId: 'taxable', ticker: 'VOO', marketValue: 60_000 },
      { accountId: 'ira',     ticker: 'BND', marketValue: 40_000 },
    ];
    const cs = rebalance(accounts, positions, DEFAULT_STRATEGY).contributionSummary;
    expect(cs.sellsUsd).toBeGreaterThan(0);
    // With no new cash, buys are fully funded by sells.
    expect(cs.newCashDeployed).toBeLessThan(1);
    expect(cs.buysUsd).toBeCloseTo(cs.sellsUsd, 2);
  });

  it('treats a cash position reduction as free cash, not a sale (issue #56)', () => {
    // Single taxable account holding only SPAXX; target is 100% FIXED_INCOME.
    // The engine sells the CASH position and buys FIXED_INCOME — net account flow is
    // zero (no new contribution). After the fix, CASH sells are excluded from sellsUsd
    // and appear in newCashDeployed instead.
    const accounts: Account[] = [
      { id: 'taxable', name: 'Taxable', institution: 'X', type: 'TAXABLE' },
    ];
    const positions: Position[] = [
      { accountId: 'taxable', ticker: 'SPAXX', marketValue: 100_000 },
    ];
    const targets = Object.fromEntries(
      ALL_ASSET_CLASSES.map(ac => [ac, ac === 'FIXED_INCOME' ? 1.0 : 0.0]),
    ) as Record<AssetClass, number>;
    const strategy: Strategy = { ...DEFAULT_STRATEGY, targets, toleranceAbs: 0 };
    const r = rebalance(accounts, positions, strategy);
    const cashSell = r.trades.find(t => t.assetClass === 'CASH' && t.deltaUsd < 0);
    expect(cashSell).toBeDefined();
    // CASH sell is free cash — it should NOT count as sellsUsd.
    expect(r.contributionSummary.sellsUsd).toBeCloseTo(0, 0);
    // Instead it shows up as new/free cash deployed.
    expect(r.contributionSummary.newCashDeployed).toBeCloseTo(100_000, -2);
  });
});

// â”€â”€â”€ Tax-advantaged-first rebalancing toggle (issue #4) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
