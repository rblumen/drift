// Result assembly: the display-facing pieces of a RebalanceResult that are
// derived from the final trade list (funding breakdown, idle cash, drift summary).

import type { Account, Strategy, RebalanceResult, AssetClass, Flag, Trade } from './types';
import { EPSILON, zeroByClass } from './utils';
import { summarizeDrift } from './driftSummary';

/**
 * Contribution-first funding breakdown (backlog #2 / issue #3).
 *
 * Decomposes the recommended trades into the share funded by new contributions
 * versus the share that requires selling existing holdings. Because per-account
 * net flow equals new cash, household-wide buysUsd = sellsUsd + newCashDeployed.
 */
function summarizeContributions(trades: Trade[]): RebalanceResult['contributionSummary'] {
  let buysUsd = 0;
  let sellsUsd = 0;
  for (const t of trades) {
    if (t.deltaUsd > 0) buysUsd += t.deltaUsd;
    // Cash reductions are free cash deployed into underweight classes — treat them
    // as new money (left box) rather than taxable sales (right box).
    else if (t.assetClass !== 'CASH') sellsUsd += -t.deltaUsd;
  }
  return {
    newCashDeployed: Math.max(0, buysUsd - sellsUsd),
    buysUsd,
    sellsUsd,
    withdrawalRaised: Math.max(0, sellsUsd - buysUsd),
  };
}

/**
 * Surface idle / free cash as the CASH asset class in the per-account display
 * maps and the reported current weights (issues #83, #84, #87).
 *
 * Two distinct kinds of uninvested cash, treated differently:
 *
 *  • **In-account idle cash** (`idleByAccount` = the user-provided per-account
 *    `newCash`): cash already sitting in the account. Deploying it into
 *    securities is an intra-account conversion that does NOT change the account
 *    balance, so it is shown under CASH in the account's "Before" view and is
 *    consumed from "After" — but it is NOT a transfer and contributes nothing to
 *    the per-account Net (#87).
 *
 *  • **Deposits** (`depositByAccount` = household freeCash routed to the account
 *    in Step 0b): new external money transferred *into* the account. It is NOT
 *    shown as pre-existing "Before" cash for the account (it hasn't arrived yet);
 *    it lands as securities in "After" via the trades it funds, and is surfaced
 *    as a deposit transfer line item in the UI. The account balance grows by the
 *    deposit, so "After" total = "Before" + deposit (#84).
 *
 * Without this, idle cash counted toward householdValue but was invisible in
 * every per-class breakdown (only cash-classified *holdings* showed up), so the
 * "Before" view summed to less than household value and deployed cash appeared in
 * "After trades" with no source. This is display-only — the engine still models
 * all newCash as net-buy capacity, so trade sizing/placement is unchanged.
 *
 *   • Before / current (per account): add idle cash to CASH.
 *   • After (projected, per account): subtract the idle cash the trades consume,
 *     so a fully deployed idle balance returns CASH to just its cash-classified
 *     holdings. Only done when the account actually traded — an all-within-
 *     tolerance account leaves its idle cash sitting, so it stays visible.
 *   • Household current weights: add idle + deposits (both are household cash on
 *     hand right now, even though a deposit isn't yet in any one account), so the
 *     weights sum to ~100%.
 *
 * Mutates the three by-account maps in place and returns the cash-adjusted
 * current weights. The tax-adjusted (after-tax) lens is left untouched.
 */
export function surfaceIdleCash(
  accountsForCash: Account[],
  idleByAccount: Record<string, number>,
  depositByAccount: Record<string, number>,
  nativeValueByAccount: Record<string, Record<AssetClass, number>>,
  projectedNativeValueByAccount: Record<string, Record<AssetClass, number>>,
  currentValueByAccount: Record<string, Record<AssetClass, number>>,
  resolvedTrades: { accountId: string; deltaUsd: number }[],
  currentWeights: Record<AssetClass, number>,
  householdValue: number,
): Record<AssetClass, number> {
  let totalCash = 0;
  for (const acct of accountsForCash) {
    const idle = Math.max(0, idleByAccount[acct.id] ?? 0);
    const deposit = Math.max(0, depositByAccount[acct.id] ?? 0);
    totalCash += idle + deposit;
    if (idle <= EPSILON) continue;
    (nativeValueByAccount[acct.id] ??= zeroByClass()).CASH += idle;
    (currentValueByAccount[acct.id] ??= zeroByClass()).CASH += idle;
    // The idle cash is consumed by the buys it funds — but only if the account
    // actually traded. An account whose classes are all within tolerance leaves
    // the idle cash sitting, so it stays visible in "After" too.
    const acctTraded = resolvedTrades.some(
      t => t.accountId === acct.id && Math.abs(t.deltaUsd) > EPSILON,
    );
    if (acctTraded) {
      const proj = (projectedNativeValueByAccount[acct.id] ??= zeroByClass());
      proj.CASH = Math.max(0, proj.CASH - idle);
    }
  }
  if (totalCash <= EPSILON || householdValue <= 0) return currentWeights;
  return { ...currentWeights, CASH: currentWeights.CASH + totalCash / householdValue };
}

/**
 * Result assembler (extracted, #128).
 *
 * The two early returns (empty household, all-within-tolerance) and the main path
 * each built a near-identical RebalanceResult object literal, differing only in the
 * genuinely path-specific inputs below. Extracting one assembler collapses those
 * three copies into a single shape so a new result field can't be added to one path
 * and forgotten on another.
 *
 * `contributionSummary` is always derived from `trades` (empty trades → an all-zero
 * summary), and the optional `taxAdjusted` view is spread in only when the caller
 * supplies it — the early returns never do (they exit before trade conversion, and
 * an untraded portfolio has no distinct after-tax projection to report). Every real
 * difference between the paths is a parameter here; nothing is inferred implicitly.
 */
export function buildResult(fields: {
  householdValue: number;
  currentWeights: Record<AssetClass, number>;
  targetWeights: Record<AssetClass, number>;
  projectedWeights: Record<AssetClass, number>;
  currentValueByAccount: Record<string, Record<AssetClass, number>>;
  nativeValueByAccount: Record<string, Record<AssetClass, number>>;
  projectedNativeValueByAccount: Record<string, Record<AssetClass, number>>;
  withdrawalByAccount: Record<string, number>;
  depositByAccount: Record<string, number>;
  trades: Trade[];
  flags: Flag[];
  /** Tax-adjusted parallel view (issue #7). Supplied only by the main path when
   *  tax adjustment is enabled; omitted (undefined) leaves it off the result. */
  taxAdjusted?: RebalanceResult['taxAdjusted'];
  /** Tolerance bands and minTradeUsd for the drift summary (#326). */
  strategy: Strategy;
}): RebalanceResult {
  // Drift is measured in the space the targets are expressed in: after-tax when
  // tax adjustment is on, nominal otherwise (#326).
  const ta = fields.taxAdjusted;
  const result: RebalanceResult = {
    householdValue: fields.householdValue,
    currentWeights: fields.currentWeights,
    targetWeights: fields.targetWeights,
    projectedWeights: fields.projectedWeights,
    currentValueByAccount: fields.currentValueByAccount,
    nativeValueByAccount: fields.nativeValueByAccount,
    projectedNativeValueByAccount: fields.projectedNativeValueByAccount,
    withdrawalByAccount: fields.withdrawalByAccount,
    depositByAccount: fields.depositByAccount,
    trades: fields.trades,
    flags: fields.flags,
    contributionSummary: summarizeContributions(fields.trades),
    driftSummary: summarizeDrift({
      currentWeights: ta?.currentWeights ?? fields.currentWeights,
      projectedWeights: ta?.projectedWeights ?? fields.projectedWeights,
      householdValue: ta?.householdValue ?? fields.householdValue,
      strategy: fields.strategy,
    }),
  };
  if (fields.taxAdjusted) result.taxAdjusted = fields.taxAdjusted;
  return result;
}
