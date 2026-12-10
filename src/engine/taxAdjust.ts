// Tax-adjusted allocation helpers (issue #7).
//
// Account-type treatment, in order of precedence:
//   • ROTH_IRA, HSA, FIVE_TWENTY_NINE → 1.0  (post-tax / qualified withdrawals)
//   • TRADITIONAL_IRA, FOUR_OH_ONE_K  → (1 − effectiveRateAtRetirement)
//   • TAXABLE                         → per-position: 1 − LTCG × max(0, 1 − B/V)
//   • OTHER                           → 1.0  (no tax treatment defined; conservative)
//
// The factor functions are pure and safe to call when the feature is disabled
// (they return 1.0 / unaltered values). The engine guards on
// strategy.taxAdjustment?.enabled before invoking the scaling pipeline, whose
// glue (context, TA→nominal conversion, per-account net correction) is at the
// end of this file. correctAccountNets mutates the trade list it is given.

import type { Account, AccountType, AssetClass, FundDecomposition, Position, Strategy, Trade, ValuesByAccount } from './types.js';
import { ALL_ASSET_CLASSES } from './types.js';
import { EPSILON, clamp01, decompositionFor, zeroByClass } from './utils.js';
import type { ClassifyFn } from './classify.js';
import { isTaxableAccount } from './placementHierarchy.js';

/**
 * Per-position tax-adjustment factor (0..1]. Multiply marketValue by this to get
 * after-tax value.
 *
 * For taxable positions with missing or unusable costBasis (undefined, NaN,
 * negative), falls back to B = V — i.e. no embedded gain, no haircut. This is
 * the conservative direction: it slightly understates the tax drag rather than
 * overstating it. The engine surfaces a MISSING_COST_BASIS flag separately so the
 * user can fill in basis and tighten the estimate. A basis above marketValue is a
 * position held at a loss: no gain to tax, so the factor is also 1.0, but it is
 * not flagged (#330).
 */
export function positionTaxFactor(
  position: Position,
  account: Account,
  taxAdjustment: NonNullable<Strategy['taxAdjustment']>,
): number {
  switch (account.type) {
    case 'ROTH_IRA':
    case 'HSA':
    case 'FIVE_TWENTY_NINE':
    case 'OTHER':
      return 1.0;
    case 'TRADITIONAL_IRA':
    case 'FOUR_OH_ONE_K':
      return clampFactor(1 - taxAdjustment.effectiveRateAtRetirement);
    case 'TAXABLE': {
      const V = position.marketValue;
      if (V <= 0) return 1.0;
      const B = usableBasis(position);
      // Fallback to B = V (no haircut) when basis is missing or implausible.
      if (B === undefined || B > V) return 1.0;
      const gain = V - B;
      const tax = taxAdjustment.marginalRateLTCG * gain;
      return clampFactor(1 - tax / V);
    }
  }
}

/** After-tax value of a single position. Equivalent to marketValue × factor. */
export function positionAfterTaxValue(
  position: Position,
  account: Account,
  taxAdjustment: NonNullable<Strategy['taxAdjustment']>,
): number {
  return position.marketValue * positionTaxFactor(position, account, taxAdjustment);
}

/**
 * Account-level effective tax factor for *new contributions* (no embedded gain).
 *
 * Used to convert tax-adjusted *buy* deltas back to nominal dollars: a $D buy in
 * after-tax terms requires D / contributionTaxFactor nominal dollars to execute.
 * Independent of any existing position because new cash deployed today has B = V
 * (zero unrealized gain).
 */
export function contributionTaxFactor(
  accountType: AccountType,
  taxAdjustment: NonNullable<Strategy['taxAdjustment']>,
): number {
  switch (accountType) {
    case 'ROTH_IRA':
    case 'HSA':
    case 'FIVE_TWENTY_NINE':
    case 'TAXABLE':
    case 'OTHER':
      return 1.0;
    case 'TRADITIONAL_IRA':
    case 'FOUR_OH_ONE_K':
      return clampFactor(1 - taxAdjustment.effectiveRateAtRetirement);
  }
}

/**
 * Returns the list of taxable positions that lack a usable costBasis. Drives
 * MISSING_COST_BASIS flag emission. Positions with marketValue ≤ 0 are skipped
 * (no tax drag to estimate anyway).
 */
export function findMissingCostBasis(
  accounts: Account[],
  positions: Position[],
): Array<{ accountId: string; ticker: string }> {
  const taxableIds = new Set(accounts.filter(isTaxableAccount).map(a => a.id));
  const out: Array<{ accountId: string; ticker: string }> = [];
  for (const p of positions) {
    if (!taxableIds.has(p.accountId)) continue;
    if (p.marketValue <= 0) continue;
    // A basis above market value is a position held at a loss, not a missing
    // basis (#330): its tax factor is simply 1.0, so it is not flagged.
    if (usableBasis(p) === undefined) {
      out.push({ accountId: p.accountId, ticker: p.ticker });
    }
  }
  return out;
}

/**
 * Wash-sale gain test (issue #5). Returns true only when we can confirm that
 * selling `assetClass` in account `accountId` realizes a *gain* — meaning there
 * is no loss for the wash-sale rule to disallow, so the warning can be safely
 * suppressed.
 *
 * Conservative by construction — returns false (i.e. "keep the warning") unless
 * every contributing holding has a usable cost basis and the aggregate is a gain:
 *   • Only plain (non-blended) positions whose classified class equals
 *     `assetClass` are considered. Blended funds (in `decompositions`) split
 *     across classes with no per-class basis, so a class held via a blended fund
 *     counts as unknown → keep the warning.
 *   • If no such position exists, or any contributing position lacks a usable
 *     basis (undefined, NaN, or negative), basis is unknown → keep the warning.
 *   • Otherwise suppress only when aggregate marketValue > aggregate costBasis.
 *
 * Pass nominal (pre-tax-scaling) positions so marketValue and costBasis line up.
 */
export function taxableClassSaleIsKnownGain(
  accountId: string,
  assetClass: AssetClass,
  positions: Position[],
  classify: ClassifyFn,
  decompositions: Record<string, FundDecomposition>,
): boolean {
  let sumV = 0;
  let sumB = 0;
  let sawPosition = false;
  for (const p of positions) {
    if (p.accountId !== accountId) continue;
    if (decompositionFor(decompositions, p.ticker)) continue;   // blended — per-class basis unknown
    if (classify(p.ticker) !== assetClass) continue;
    if (p.marketValue <= 0) continue;
    const B = usableBasis(p);
    if (B === undefined) return false;  // basis unknown
    sawPosition = true;
    sumV += p.marketValue;
    sumB += B;
  }
  if (!sawPosition) return false;
  return sumV > sumB;
}

/**
 * A position's cost basis when it is usable (present, finite, non-negative), else
 * undefined. The schema already requires a non-negative number, but this check
 * stays: the engine also receives positions the schema never saw (linked holdings
 * composed from stored rows, direct callers and tests).
 */
function usableBasis(p: Position): number | undefined {
  const B = p.costBasis;
  return B !== undefined && Number.isFinite(B) && B >= 0 ? B : undefined;
}

/** A tax factor clamped to [0, 1]; a non-finite factor (from an out-of-range
 *  rate in an unvalidated strategy) falls back to 1.0, no haircut. */
function clampFactor(x: number): number {
  return Number.isFinite(x) ? clamp01(x) : 1.0;
}

// ── Tax-adjusted allocation (issue #7) ───────────────────────────────────────
//
// When strategy.taxAdjustment.enabled, the engine runs in *after-tax* dollar
// space: positions and newCash are scaled by their per-position / per-account
// tax factor before rollup, so drift detection and target sizing reflect the
// user's true after-tax wealth and target mix.
//
// Trades emerge from the engine in TA dollars. They are converted back to
// nominal at the end so the user transacts the right amount at the broker:
//   • Buys      → divide by contribTaf(acct.type)  (new buys have B = V)
//   • Sells     → divide by slotTaf[acct][class]   (avg taf of what's there)
//
// For Roth/HSA/529/Taxable buys and Roth/HSA/529 sells, the factor is 1 and
// the conversion is a no-op. For Trad/401k sells, it's the uniform (1 − eff).
// For Taxable sells, slotTaf reflects the *embedded* gain of the slot — selling
// $1 TA-dollars from a high-gain slot requires more than $1 nominal, so
// per-account nominal sums diverge from TA sums. A post-conversion balance pass
// (mirroring Step 8.5) re-aligns each account's net to its real newCash by
// trimming the largest opposite-sign trade.

export interface TaxAdjustContext {
  scaledAccounts:  Account[];
  scaledPositions: Position[];
  /** Avg taf for each (account, class) slot, keyed by post-rollup,
   *  post-consolidation class (see buildSlotTaf, #322). Used to convert
   *  engine-emitted TA sell deltas back to nominal. Slots with no positions fall
   *  back to contribTaf for the account type. */
  slotTaf:         ValuesByAccount;
  /** Contribution taf per account, keyed by id. Used for buy conversions and
   *  for scaling newCash (a fungible cash flow into/out of the account). */
  contribTaf:      Record<string, number>;
}

export function buildTaxAdjustContext(
  accounts: Account[],
  positions: Position[],
  taxAdjustment: NonNullable<Strategy['taxAdjustment']>,
): TaxAdjustContext {
  const contribTaf: Record<string, number> = {};
  for (const a of accounts) contribTaf[a.id] = contributionTaxFactor(a.type, taxAdjustment);
  const acctById = new Map(accounts.map(a => [a.id, a] as const));

  // Scale newCash (the net deposit/withdrawal cash flow for the account) by the
  // account-type contribution taf. For Roth/HSA/529/Taxable this is 1.0 (cash
  // is fungible at face value); for Trad/401k it's (1 − effectiveRate), which
  // is the right TA value of a dollar flowing into or out of the account.
  const scaledAccounts = accounts.map(a => {
    if (a.newCash === undefined) return a;
    return { ...a, newCash: a.newCash * contribTaf[a.id] };
  });

  // Scale each position's marketValue by its tax factor. Blended funds get
  // their account-type-derived taf (uniform across the fund). Locked positions
  // are scaled too — they still count in totals; the lock just prevents trades.
  const scaledPositions = positions.map(p => {
    const acct = acctById.get(p.accountId);
    if (!acct) return p;
    const taf = positionTaxFactor(p, acct, taxAdjustment);
    return { ...p, marketValue: p.marketValue * taf };
  });

  // slotTaf is filled in by buildSlotTaf once both roll-ups exist (#322).
  return { scaledAccounts, scaledPositions, slotTaf: {}, contribTaf };
}

/**
 * Average tax factor per (account, class) slot: the slot's after-tax value over
 * its nominal value. Both maps must come out of the same rollup and parent-class
 * consolidation the engine runs, so the slots are keyed by the classes trades are
 * emitted under (#322). Keying by the raw classify/decomposition class missed
 * every slot that roll-up split into child classes or consolidation merged into a
 * parent, and those sells fell back to a factor of 1. A slot with no holdings
 * falls back to the account's contribution factor.
 */
export function buildSlotTaf(
  accounts: Account[],
  nominalByAccount: ValuesByAccount,
  taByAccount: ValuesByAccount,
  contribTaf: Record<string, number>,
): ValuesByAccount {
  const slotTaf: ValuesByAccount = {};
  for (const a of accounts) {
    slotTaf[a.id] = zeroByClass();
    for (const ac of ALL_ASSET_CLASSES) {
      const nom = nominalByAccount[a.id]?.[ac] ?? 0;
      slotTaf[a.id][ac] = nom > EPSILON
        ? (taByAccount[a.id]?.[ac] ?? 0) / nom
        : contribTaf[a.id];
    }
  }
  return slotTaf;
}

/** Convert a TA-space trade delta back to nominal. */
export function convertTradeToNominal(trade: Trade, ctx: TaxAdjustContext): Trade {
  const factor = trade.deltaUsd >= 0
    ? ctx.contribTaf[trade.accountId]
    : ctx.slotTaf[trade.accountId][trade.assetClass];
  // A zero factor is reachable: a 100% retirement rate, or a 100% gains rate on a
  // zero-basis holding, values the slot at nothing after tax (#349). There is no
  // nominal equivalent to convert to, so the trade is left as it is.
  if (factor <= EPSILON) return trade;
  return { ...trade, deltaUsd: trade.deltaUsd / factor };
}

/**
 * Per-account balance correction (#126).
 *
 * Shared by Step 8.5 (post-minTradeUsd-filter correction), Step 8.7 (a capped
 * blended-fund sale) and the tax-adjustment nominal re-balance pass; callers
 * differ only in how each account's expected net is sourced.
 *
 * For each account: compute net = Σ deltaUsd across all kept trades. A non-zero
 * net means small trades were filtered asymmetrically (Step 8.5), or TA→nominal
 * conversion made per-account sums diverge from the user's real newCash (tax pass).
 * The expected net is the account's real newCash (zero when no contributions are
 * being deployed) — supplied by the caller via `expectedNetOf`.
 *
 * Fix: find the largest kept trade on the imbalanced side and shrink it by the
 * residual imbalance. If the adjustment would push it below minTradeUsd, drop it
 * entirely. Dropping removes the WHOLE trade, not just the residual, so the
 * account's net then overshoots the other way by the part of the trade beyond
 * the residual (#300); the loop re-measures the net and corrects again, on
 * whichever side is now imbalanced, until it balances. Every pass either
 * balances the account or removes a trade, so the loop terminates.
 *
 * `canAdjust` (optional) limits which trades may be shrunk or dropped — Step 8.7
 * uses it to leave its own blended-fund legs and buy-backs intact (#301).
 *
 * Mutates `trades` in place (every call site splices/replaces this array directly).
 */
export function correctAccountNets(
  trades: Trade[],
  accounts: Account[],
  expectedNetOf: (acct: Account) => number,
  minTradeUsd: number,
  canAdjust: (t: Trade) => boolean = () => true,
): void {
  for (const acct of accounts) {
    const expectedNet = expectedNetOf(acct);
    for (;;) {
      const acctTrades = trades.filter(t => t.accountId === acct.id);
      const net = acctTrades.reduce((s, t) => s + t.deltaUsd, 0);
      const residual = net - expectedNet;
      if (Math.abs(residual) < EPSILON) break;

      // residual > 0: the account buys more than its cash flow funds → shrink the largest buy.
      // residual < 0: it sells more than the cash flow needs → shrink the largest sell.
      const targetSign = residual > 0 ? 1 : -1;
      const cand = acctTrades
        .filter(t => Math.sign(t.deltaUsd) === targetSign && canAdjust(t))
        .sort((a, b) => Math.abs(b.deltaUsd) - Math.abs(a.deltaUsd))[0];
      if (!cand) break; // nothing left on that side to shrink

      const idx = trades.indexOf(cand);
      const adjust = Math.min(Math.abs(residual), Math.abs(cand.deltaUsd));
      const newDelta = cand.deltaUsd - targetSign * adjust;
      if (Math.abs(newDelta) < minTradeUsd) {
        trades.splice(idx, 1);
      } else {
        trades[idx] = { ...cand, deltaUsd: newDelta };
        // A shrink by the full residual balances the account; a shrink capped at
        // the trade's own size took it to zero (kept only when minTradeUsd is 0),
        // so loop again for the rest.
        if (adjust >= Math.abs(residual) - EPSILON) break;
      }
    }
  }
}
