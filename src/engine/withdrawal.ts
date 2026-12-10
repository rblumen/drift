import type { Account, AccountType, Flag } from './types.js';
import { isTaxableAccount } from './placementHierarchy.js';
import { fillOrdered } from './cashfill.js';
import { EPSILON } from './utils.js';

// Drawdown / withdrawal helpers (issue #14): which accounts fund a withdrawal,
// in what order, and how much each one raises.

/**
 * Default drain order seeded from account type: taxable first, then tax-deferred,
 * then HSA, then Roth, then 529, then other. Users override per account via
 * withdrawalPriority to deviate from the default tax order.
 */
const WITHDRAWAL_PRIORITY_SEED: Record<AccountType, number> = {
  TAXABLE: 10,
  TRADITIONAL_IRA: 20,
  FOUR_OH_ONE_K: 20,
  HSA: 30,
  ROTH_IRA: 40,
  FIVE_TWENTY_NINE: 50,
  OTHER: 60,
};

export function defaultWithdrawalPriority(type: AccountType): number {
  return WITHDRAWAL_PRIORITY_SEED[type];
}

export function withdrawalPriorityOf(a: Account): number {
  return a.withdrawalPriority ?? defaultWithdrawalPriority(a.type);
}

/**
 * Default eligibility when acceptsWithdrawals is unset: taxable accounts are
 * eligible; tax-advantaged accounts are restricted (early-withdrawal penalties).
 * Locked accounts never fund withdrawals. RMDs bypass this — see below.
 */
export function isWithdrawalEligible(a: Account): boolean {
  if (a.locked) return false;
  if (a.acceptsWithdrawals !== undefined) return a.acceptsWithdrawals;
  return isTaxableAccount(a);
}

/**
 * Resolve how much each account funds toward a withdrawal. The total raised is
 * Σ RMD + the additional (discretionary) amount — RMDs are always additive, never
 * a ceiling:
 *   1. Forced RMDs first — mandatory, so they ignore eligibility (bounded only by
 *      the account's sellable value).
 *   2. The additional amount drains withdrawal-eligible accounts (which includes
 *      "Required" accounts that also carry an RMD) in ascending withdrawalPriority
 *      via fillOrdered, each capped at its remaining sellable value.
 * Emits WITHDRAWAL_SHORTFALL when eligible capacity can't cover the additional need.
 */
export function computeWithdrawalAllocations(
  accounts: Account[],
  sellable: Record<string, number>,
  additionalWithdrawal: number,
): { alloc: Record<string, number>; flags: Flag[] } {
  const flags: Flag[] = [];

  const forced: Record<string, number> = {};
  for (const a of accounts) {
    const rmd = Math.min(a.rmdDueUsd ?? 0, sellable[a.id] ?? 0);
    if (rmd > EPSILON) forced[a.id] = rmd;
  }

  const order = accounts
    .filter(isWithdrawalEligible)
    .sort((a, b) => withdrawalPriorityOf(a) - withdrawalPriorityOf(b) || a.id.localeCompare(b.id))
    .map(a => a.id);
  const roomOf = (id: string): number => Math.max(0, (sellable[id] ?? 0) - (forced[id] ?? 0));
  const { alloc: disc, residual } = fillOrdered(order, roomOf, Math.max(0, additionalWithdrawal));
  if (residual > EPSILON) flags.push({ kind: 'WITHDRAWAL_SHORTFALL', amountUsd: residual });

  const alloc: Record<string, number> = {};
  for (const a of accounts) {
    const v = (forced[a.id] ?? 0) + (disc[a.id] ?? 0);
    if (v > EPSILON) alloc[a.id] = v;
  }
  return { alloc, flags };
}
