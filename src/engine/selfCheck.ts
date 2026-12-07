import type { AssetClass, Flag, Trade } from './types';
import { ALL_ASSET_CLASSES } from './types';

/**
 * End-of-run self-checks (issue #297).
 *
 * A safety net run once on the final trade list. Each check is cheap (one pass
 * over trades and classes) and, on failure, yields an ENGINE_CHECK_FAILED flag
 * that the Results panel shows as a blocking banner. Nothing here throws: a
 * failed check is a condition the UI can surface, so it never stops the run.
 *
 *  1. ACCOUNT_NET — every account's trades net to its expected net flow
 *     (newCash, plus deposits, minus any withdrawal allocated to it). Hard
 *     constraint 3 in PRINCIPLES.md. Cash left undeployed is allowed; see
 *     checkAccountNets.
 *  2. DRIFT_WORSE — projected household drift is no worse than current drift.
 *     Drift is the total absolute deviation Σ|weight − target|, with any cash
 *     that the run leaves undeployed (or the planned withdrawal) counted as CASH,
 *     so current and projected both sum to the same household value.
 */

/** Dollar slack for the per-account net check: float noise from proportional splits. */
export const NET_CHECK_TOLERANCE_USD = 1;

export interface AccountNetExpectation {
  accountId: string;
  expectedNetUsd: number;
}

/**
 * Per-account net check. A violation is phantom cash:
 *  • buys beyond the account's cash flow (net > expected) — money that isn't there,
 *    including a withdrawal that the trades don't actually raise; or
 *  • sells beyond it (net < min(expected, 0)) — proceeds with nowhere to go.
 * Leaving part of a positive cash flow undeployed (0 ≤ net < expected) is not a
 * violation: that cash stays in the account, and other flags (NO_ELIGIBLE_ACCOUNT,
 * minTradeUsd) explain why it could not be invested.
 */
export function checkAccountNets(
  trades: Trade[],
  expectations: AccountNetExpectation[],
): Flag[] {
  const flags: Flag[] = [];
  for (const { accountId, expectedNetUsd } of expectations) {
    const actualNetUsd = trades
      .filter(t => t.accountId === accountId)
      .reduce((s, t) => s + t.deltaUsd, 0);
    const overspent = actualNetUsd > expectedNetUsd + NET_CHECK_TOLERANCE_USD;
    const oversold = actualNetUsd < Math.min(expectedNetUsd, 0) - NET_CHECK_TOLERANCE_USD;
    if (overspent || oversold) {
      flags.push({ kind: 'ENGINE_CHECK_FAILED', check: 'ACCOUNT_NET', accountId, expectedNetUsd, actualNetUsd });
    }
  }
  return flags;
}

/**
 * Total absolute deviation from target, Σ|value/householdValue − target|, where
 * the gap between householdValue and Σ value (cash not held in any class: idle
 * cash, or a withdrawal still to leave) is counted as CASH.
 */
export function householdDrift(
  valueByClass: Record<AssetClass, number>,
  householdValue: number,
  targets: Record<AssetClass, number>,
): number {
  if (householdValue <= 0) return 0;
  const held = ALL_ASSET_CLASSES.reduce((s, ac) => s + valueByClass[ac], 0);
  const unheldCash = householdValue - held;
  let drift = 0;
  for (const ac of ALL_ASSET_CLASSES) {
    const v = valueByClass[ac] + (ac === 'CASH' ? unheldCash : 0);
    drift += Math.abs(v / householdValue - (targets[ac] ?? 0));
  }
  return drift;
}

/**
 * Flags a plan whose projected drift exceeds current drift by more than one
 * minimum trade's worth of weight — the engine's own resolution, below which a
 * difference is dust the user has opted out of trading.
 */
export function checkDriftNotWorse(
  currentValue: Record<AssetClass, number>,
  trades: Trade[],
  householdValue: number,
  targets: Record<AssetClass, number>,
  minTradeUsd: number,
): Flag[] {
  if (householdValue <= 0) return [];
  const projected = { ...currentValue };
  for (const t of trades) projected[t.assetClass] += t.deltaUsd;
  const currentDrift = householdDrift(currentValue, householdValue, targets);
  const projectedDrift = householdDrift(projected, householdValue, targets);
  const slack = Math.max(1e-9, minTradeUsd / householdValue);
  if (projectedDrift > currentDrift + slack) {
    return [{ kind: 'ENGINE_CHECK_FAILED', check: 'DRIFT_WORSE', currentDrift, projectedDrift }];
  }
  return [];
}
