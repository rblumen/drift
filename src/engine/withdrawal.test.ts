import { describe, it, expect } from 'vitest';
import type { Account, Position } from './types';
import { DEFAULT_STRATEGY } from './strategy';
import { rebalance } from './rebalance';

// â”€â”€â”€ helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

function accountSum(trades: ReturnType<typeof rebalance>['trades'], accountId: string) {
  return trades.filter(t => t.accountId === accountId).reduce((s, t) => s + t.deltaUsd, 0);
}

// Within $1 â€” rounding from proportional splits; anything tighter is noise.
const near = (a: number, b: number, tol = 1) => Math.abs(a - b) <= tol;

// â”€â”€â”€ shared fixtures â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// Zero-tolerance strategy: disables the Â±5% suppression band so all asset classes
// participate in placement. Needed for greenfield tests where small-target classes
// (ALTERNATIVES 2.5%, EMERGING_INTL 3%) would otherwise fall inside the default 5% band.
const ZERO_TOL_STRATEGY = { ...DEFAULT_STRATEGY, toleranceAbs: 0 };

describe('Goal 4: plannedWithdrawal â€” drawdown', () => {
  // schwab (taxable, eligible by default) $200k; ira (traditional, RESTRICTED by
  // default) $300k. Net trade delta per account == its (negative) withdrawal.
  const ACCOUNTS: Account[] = [
    { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE'         },
    { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA' },
  ];
  const POSITIONS: Position[] = [
    { accountId: 'schwab', ticker: 'MUNY',  marketValue: 200_000 },
    { accountId: 'ira',    ticker: 'FZROX', marketValue: 300_000 },
  ];

  it('raises the full planned amount from the eligible account; net flow = âˆ’W', () => {
    // Only schwab is eligible (ira is tax-advantaged â†’ restricted by default), so
    // it funds the whole $50k. Household value drops by the withdrawal.
    const r = rebalance(ACCOUNTS, POSITIONS, ZERO_TOL_STRATEGY, {}, {}, 0, 50_000);
    expect(near(accountSum(r.trades, 'schwab'), -50_000, 200)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'),    0,       200)).toBe(true);
    expect(r.householdValue).toBeCloseTo(450_000, 0);
    expect(near(r.contributionSummary.withdrawalRaised, 50_000, 200)).toBe(true);
    expect(r.flags.some(f => f.kind === 'WITHDRAWAL_SHORTFALL')).toBe(false);
  });

  it('drains eligible accounts in withdrawalPriority order, spilling when exhausted', () => {
    const accounts: Account[] = [
      { id: 'a', name: 'A', institution: 'Schwab', type: 'TAXABLE', withdrawalPriority: 10 },
      { id: 'b', name: 'B', institution: 'Schwab', type: 'TAXABLE', withdrawalPriority: 20 },
    ];
    const positions: Position[] = [
      { accountId: 'a', ticker: 'MUNY', marketValue: 30_000 },
      { accountId: 'b', ticker: 'MUNY', marketValue: 100_000 },
    ];
    // $50k: a (priority 10) drains its full $30k sellable, b (priority 20) covers $20k.
    const r = rebalance(accounts, positions, ZERO_TOL_STRATEGY, {}, {}, 0, 50_000);
    expect(near(accountSum(r.trades, 'a'), -30_000, 200)).toBe(true);
    expect(near(accountSum(r.trades, 'b'), -20_000, 200)).toBe(true);
  });

  it('withdraws Î£ RMD + the additional amount (RMDs are additive, not a ceiling)', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE'         },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA', rmdDueUsd: 20_000 },
    ];
    // $20k RMD (ira) + $30k additional (drains the eligible taxable account) = $50k.
    const r = rebalance(accounts, POSITIONS, ZERO_TOL_STRATEGY, {}, {}, 0, 30_000);
    expect(near(accountSum(r.trades, 'ira'),    -20_000, 200)).toBe(true);
    expect(near(accountSum(r.trades, 'schwab'), -30_000, 200)).toBe(true);
    expect(r.householdValue).toBeCloseTo(450_000, 0);
  });

  it('routes no discretionary withdrawal to a restricted (tax-advantaged) account', () => {
    // ira is restricted by default â†’ all $40k comes from the taxable account.
    const r = rebalance(ACCOUNTS, POSITIONS, ZERO_TOL_STRATEGY, {}, {}, 0, 40_000);
    expect(near(accountSum(r.trades, 'schwab'), -40_000, 200)).toBe(true);
    expect(near(accountSum(r.trades, 'ira'),    0,       200)).toBe(true);
  });

  it('takes a forced RMD even from a restricted account, with no additional amount', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab',   type: 'TAXABLE'         },
      { id: 'ira',    name: 'IRA',    institution: 'Fidelity', type: 'TRADITIONAL_IRA', rmdDueUsd: 25_000 },
    ];
    // additional = 0, so only the $25k RMD is taken â€” from the restricted ira.
    const r = rebalance(accounts, POSITIONS, ZERO_TOL_STRATEGY, {}, {}, 0, 0);
    expect(near(accountSum(r.trades, 'ira'),    -25_000, 200)).toBe(true);
    expect(near(accountSum(r.trades, 'schwab'), 0,       200)).toBe(true);
  });

  it('processes a withdrawal and free-cash deposit independently in the same run', () => {
    // Deposits and withdrawals are independent passes that net per account.
    // a (lower id) drains the $30k withdrawal â†’ net âˆ’$30k. The $30k of free cash
    // routes to the largest-capacity account b (concentrate-then-spill) â†’ net +$30k.
    const accounts: Account[] = [
      { id: 'a', name: 'A', institution: 'Schwab', type: 'TAXABLE' },
      { id: 'b', name: 'B', institution: 'Schwab', type: 'TAXABLE' },
    ];
    const positions: Position[] = [
      { accountId: 'a', ticker: 'MUNY', marketValue: 100_000 },
      { accountId: 'b', ticker: 'MUNY', marketValue: 300_000 },
    ];
    const r = rebalance(accounts, positions, ZERO_TOL_STRATEGY, {}, {}, 30_000, 30_000);
    expect(near(accountSum(r.trades, 'a'), -30_000, 200)).toBe(true);
    expect(near(accountSum(r.trades, 'b'),  30_000, 200)).toBe(true);
    expect(r.flags.some(f => f.kind === 'EXCESS_CASH')).toBe(false);
    // Household value is unchanged: +$30k deposit âˆ’ $30k withdrawal.
    expect(r.householdValue).toBeCloseTo(400_000, 0);
  });

  it('emits WITHDRAWAL_SHORTFALL when the additional amount exceeds eligible capacity', () => {
    const accounts: Account[] = [
      { id: 'schwab', name: 'Schwab', institution: 'Schwab', type: 'TAXABLE' },
    ];
    const positions: Position[] = [
      { accountId: 'schwab', ticker: 'MUNY',  marketValue: 30_000, locked: true },
      { accountId: 'schwab', ticker: 'FZROX', marketValue: 70_000 },
    ];
    // Only the $70k FZROX is sellable (MUNY is locked); a $90k additional withdrawal
    // leaves a $20k shortfall.
    const r = rebalance(accounts, positions, ZERO_TOL_STRATEGY, {}, {}, 0, 90_000);
    const flag = r.flags.find(f => f.kind === 'WITHDRAWAL_SHORTFALL');
    expect(flag).toBeDefined();
    expect(flag?.kind === 'WITHDRAWAL_SHORTFALL' && near(flag.amountUsd, 20_000, 1)).toBe(true);
    expect(near(accountSum(r.trades, 'schwab'), -70_000, 200)).toBe(true);
  });

  it('still lands the household on target after a withdrawal (allocation-preserving)', () => {
    // With zero tolerance the engine rebalances to the (reduced) post-withdrawal
    // targets, so the drawdown does not knock the household off its allocation.
    const r = rebalance(ACCOUNTS, POSITIONS, ZERO_TOL_STRATEGY, {}, {}, 0, 50_000);
    for (const ac of ['US_LARGE_CAP', 'FIXED_INCOME'] as const) {
      expect(near(r.projectedWeights[ac], ZERO_TOL_STRATEGY.targets[ac], 0.01)).toBe(true);
    }
  });

  it('plannedWithdrawal=0 with no RMD is a no-op', () => {
    const withZero    = rebalance(ACCOUNTS, POSITIONS, ZERO_TOL_STRATEGY, {}, {}, 0, 0);
    const withDefault = rebalance(ACCOUNTS, POSITIONS, ZERO_TOL_STRATEGY);
    expect(withZero.trades).toEqual(withDefault.trades);
    expect(withZero.householdValue).toBe(withDefault.householdValue);
  });
});

// â”€â”€â”€ step 7.7 â€” redirect taxable equity sells to tax-advantaged accounts â”€â”€â”€â”€â”€
//
// Scenario: taxable holds equity that is overweight at household level. Without
// the redirect, the engine would sell equity in taxable (bad: triggers capital
// gains). With step 7.7, the sell is moved to the TA account instead.
