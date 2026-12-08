import type { Account, AccountType, Position, Strategy, RebalanceResult, AssetClass, Flag, FundDecomposition, Trade, SpilloverOccupant } from './types';
import { ALL_ASSET_CLASSES } from './types';
import { makeClassifier } from './classify';
import { rollup } from './rollup';
import { resolveTradeVehicles } from './resolve';
import { nativeAllocationByAccount, projectedNativeAllocationByAccount } from './nativeAllocation';
import { consolidateParentClasses, childrenOf, CLASS_HIERARCHY, PARENT_CLASS, synthesizeImplicitDecompositions, normalizeDecompositions } from './hierarchy';
import { accountBucket, greedyPlace } from './placement';
import { targetTaxTreatment } from './placementHierarchy';
import { fillOrdered } from './cashfill';
import { deriveAdvisoryFlags } from './advisoryFlags';
import { EPSILON, effectiveTolerance, targetTolerance, zeroByClass } from './utils';
import { checkAccountNets, checkDriftNotWorse } from './selfCheck';
import { summarizeDrift } from './driftSummary';
import {
  positionTaxFactor,
  contributionTaxFactor,
  findMissingCostBasis,
} from './taxAdjust';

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

interface TaxAdjustContext {
  scaledAccounts:  Account[];
  scaledPositions: Position[];
  /** Avg taf for each (account, class) slot, keyed by post-rollup,
   *  post-consolidation class (see buildSlotTaf, #322). Used to convert
   *  engine-emitted TA sell deltas back to nominal. Slots with no positions fall
   *  back to contribTaf for the account type. */
  slotTaf:         Record<string, Record<AssetClass, number>>;
  /** Contribution taf per account, keyed by id. Used for buy conversions and
   *  for scaling newCash (a fungible cash flow into/out of the account). */
  contribTaf:      Record<string, number>;
}

function buildTaxAdjustContext(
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
function buildSlotTaf(
  accounts: Account[],
  nominalByAccount: Record<string, Record<AssetClass, number>>,
  taByAccount: Record<string, Record<AssetClass, number>>,
  contribTaf: Record<string, number>,
): Record<string, Record<AssetClass, number>> {
  const slotTaf: Record<string, Record<AssetClass, number>> = {};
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
function convertTradeToNominal(trade: Trade, ctx: TaxAdjustContext): Trade {
  const factor = trade.deltaUsd >= 0
    ? ctx.contribTaf[trade.accountId]
    : ctx.slotTaf[trade.accountId][trade.assetClass];
  if (factor <= EPSILON) return trade; // defensive — shouldn't happen
  return { ...trade, deltaUsd: trade.deltaUsd / factor };
}

/**
 * Per-account balance correction (extracted, #126).
 *
 * Shared by Step 8.5 (post-minTradeUsd-filter correction) and the tax-adjustment
 * nominal re-balance pass — the two call sites ran byte-identical copies of this
 * loop, differing only in how each account's expected net is sourced.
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
function correctAccountNets(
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

// ── Drawdown / withdrawal helpers (issue #14) ────────────────────────────────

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
  return WITHDRAWAL_PRIORITY_SEED[type] ?? 60;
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
  return accountBucket(a.type) === 'TAXABLE';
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
function computeWithdrawalAllocations(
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

/**
 * Step 7.7 — Tax-aware sell shaping.
 *
 * After greedyPlace and the gap-fill (steps 7–7.5), scan for taxable sells on
 * TAX_ADVANTAGED-preferred asset classes and redirect them to TA accounts where
 * possible by performing a 4-way swap of Δ dollars:
 *
 *   targetLocation[T][ac] += Δ   T sells Δ less of ac  (keeps the position)
 *   targetLocation[A][ac] -= Δ   A's ac target shrinks  (A "absorbs" the sell)
 *   targetLocation[T][Y]  -= Δ   T buys Δ less of Y    (the per-account offset)
 *   targetLocation[A][Y]  += Δ   A buys Δ more of Y    (restores A's balance)
 *
 * Invariants preserved:
 *   • Σ_ac targetLocation[acct][ac] = freeCapacity[acct]   (per-account net-zero)
 *   • Σ_acct targetLocation[acct][ac]                       (household class totals)
 *
 * Constraints:
 *   • Δ ≤ targetLocation[A][ac]  → A's target never goes negative
 *   • Δ ≤ tBuyY                  → T's buy of Y only shrinks, never flips to a sell
 *   • ac prefers TAX_ADVANTAGED  → don't redirect FIXED_INCOME / CASH sells
 *   • A must be eligible for both ac and Y
 */
function redirectTaxableSells(
  accounts: Account[],
  unlockedCurrent: Record<string, Record<AssetClass, number>>,
  targetLocation: Record<string, Record<AssetClass, number>>,
  effectiveAllowed: Record<string, Set<AssetClass>>,
  strategy: Strategy,
): void {
  const taxableAccounts = accounts.filter(a => accountBucket(a.type) === 'TAXABLE');
  const taAccounts      = accounts.filter(a => accountBucket(a.type) === 'TAX_ADVANTAGED');

  for (const T of taxableAccounts) {
    for (const ac of ALL_ASSET_CLASSES) {
      // Only redirect sells of classes whose primary home is tax-advantaged. The
      // preference may be the broad bucket or a specific tier (TAX_DEFERRED / TAX_FREE,
      // issue #89) — all are sheltered homes, so all are eligible for redirect.
      const prefTarget = (strategy.placement[ac] ?? ['TAX_ADVANTAGED', 'TAXABLE'])[0];
      if (targetTaxTreatment(prefTarget, accounts) !== 'TAX_ADVANTAGED') continue;

      let toRedirect = unlockedCurrent[T.id][ac] - targetLocation[T.id][ac];
      if (toRedirect <= EPSILON) continue; // T is not selling this class

      for (const A of taAccounts) {
        if (toRedirect <= EPSILON) break;
        if (!effectiveAllowed[A.id].has(ac)) continue;
        // Quick pre-check: A must have some ac target to give up.
        if (targetLocation[A.id][ac] <= EPSILON) continue;

        // Iterate compensating classes Y: T has a net buy of Y and A can hold Y.
        for (const Y of ALL_ASSET_CLASSES) {
          if (toRedirect <= EPSILON) break;
          if (Y === ac) continue;

          // For TAXABLE-preferred classes (e.g. FIXED_INCOME), only allow as Y when
          // A already has a greedyPlace allocation for Y. That means FI was already
          // being put in A as a spillover — extending it is acceptable. Creating a
          // brand-new FI-in-TA position would silently undo the placement intent.
          const yPrefTarget = (strategy.placement[Y] ?? ['TAX_ADVANTAGED', 'TAXABLE'])[0];
          if (targetTaxTreatment(yPrefTarget, accounts) !== 'TAX_ADVANTAGED' && targetLocation[A.id][Y] <= EPSILON) continue;

          // Re-read live value — earlier Y iterations may have reduced it.
          const aAbsorbNow = targetLocation[A.id][ac];
          if (aAbsorbNow <= EPSILON) break; // A is exhausted for this ac

          const tBuyY = targetLocation[T.id][Y] - unlockedCurrent[T.id][Y];
          if (tBuyY <= EPSILON) continue; // T has no net buy of Y to use as offset
          if (!effectiveAllowed[A.id].has(Y)) continue;

          const redirect = Math.min(toRedirect, aAbsorbNow, tBuyY);
          if (redirect <= EPSILON) continue;

          targetLocation[T.id][ac] += redirect;
          targetLocation[A.id][ac] -= redirect;
          targetLocation[T.id][Y]  -= redirect;
          targetLocation[A.id][Y]  += redirect;

          toRedirect -= redirect;
        }
      }
    }
  }
}

/**
 * Step 8.7 — Composite-sell synthesis for blended funds (issue #40).
 *
 * See the call site in `rebalance` for the high-level intent. Implementation notes:
 *
 *  • `nonBlendedSellable[ac]` is what non-blended unlocked positions in A can
 *    absorb for sub-class `ac`. It equals `unlockedCurrent[A][ac]` minus the
 *    blended-fund contribution to that slot.
 *  • `residual[ac]` is the part of the engine's existing sell demand for `ac`
 *    that non-blended positions can't cover. That's what the blended fund must
 *    sell.
 *  • The binding sub-class — the one with the largest `residual / weight` ratio —
 *    sets the fund sale rate `r`. Other sub-classes get over-sold by
 *    `r·w[ac]·V - residual[ac]`.
 *  • Each over-sell gets a compensating buy in the same slot, tagged so the
 *    resolver routes it to a non-blended ticker. Net per-account delta is
 *    preserved, satisfying Principle #3.
 *  • A sub-class the account can't buy back (not in effectiveAllowed) is never
 *    over-sold (#301). Its fund slice is first netted against the account's own
 *    planned sell of that class (selling it through the fund instead of a
 *    non-blended holding), and `r` is capped so the slice never exceeds that
 *    planned sell. When the cap binds, the binding class's sell demand the fund
 *    can no longer cover is unexecutable: it is trimmed to what non-blended
 *    holdings can deliver, and the account's plain buys shrink to keep its net
 *    at newCash. The classes left short surface through Step 11.
 *  • Multiple blended funds in one account are processed largest-first; each
 *    one's contribution decrements the remaining sell demand seen by later funds.
 */
function synthesizeBlendedFundSells(
  accounts: Account[],
  positions: Position[],
  decompositions: Record<string, FundDecomposition>,
  trades: Trade[],
  unlockedCurrent: Record<string, Record<AssetClass, number>>,
  effectiveAllowed: Record<string, Set<AssetClass>>,
  strategy: Strategy,
): Flag[] {
  const flags: Flag[] = [];

  for (const A of accounts) {
    if (A.locked) continue;

    const heldFunds = positions
      .filter(p => p.accountId === A.id && decompositions[p.ticker.toUpperCase()] && !p.locked)
      .sort((a, b) => b.marketValue - a.marketValue);
    if (heldFunds.length === 0) continue;

    // Express each fund in the engine's EFFECTIVE class vocabulary — the same lens
    // rollup + consolidateParentClasses put holdings and sell demand through (issue
    // #215). A parent-level slice (an implicit total-market fund's US_TOTAL_MARKET,
    // a TDF's US_TOTAL_MARKET sleeve) fans out to its cap children when they are
    // targeted individually; a child-level slice folds back to its parent when the
    // parent is targeted. Reasoning in the RAW vocabulary made this step silently
    // no-op for parent-level slices — the per-cap sell demand is keyed at the leaf,
    // so residual computed to 0 (the #215 bug, and the identical latent gap for
    // TDFs). A fund whose effective composition collapses to a SINGLE class has no
    // composition to preserve — the ordinary sell path already routes it to the fund
    // correctly — so it is not a composite-sell candidate (this keeps a broad bond
    // fund targeted at the parent level byte-identical to pre-#215 behavior).
    const effByFund = new Map<string, Partial<Record<AssetClass, number>>>();
    const blendedFunds = heldFunds.filter(B => {
      const eff = effectiveDecomposition(decompositions[B.ticker.toUpperCase()]!, strategy.targets);
      const legs = (Object.keys(eff) as AssetClass[]).filter(ac => (eff[ac] ?? 0) > 0);
      if (legs.length < 2) return false;
      effByFund.set(B.ticker.toUpperCase(), eff);
      return true;
    });
    if (blendedFunds.length === 0) continue;

    const inTaxable = accountBucket(A.type) === 'TAXABLE';
    const canRebuy = (ac: AssetClass) => effectiveAllowed[A.id]?.has(ac) ?? false;
    let capped = false; // #301: some fund's sale rate was capped in this account

    // Total non-locked blended-fund contribution per sub-class in A (effective).
    const blendedContrib = zeroByClass();
    for (const B of blendedFunds) {
      const w = effByFund.get(B.ticker.toUpperCase())!;
      for (const [ac, weight] of Object.entries(w) as [AssetClass, number][]) {
        blendedContrib[ac] += B.marketValue * (weight ?? 0);
      }
    }

    // Slot value that does NOT come from a blended fund and isn't locked.
    const nonBlendedSellable = zeroByClass();
    for (const ac of ALL_ASSET_CLASSES) {
      nonBlendedSellable[ac] = Math.max(0, unlockedCurrent[A.id][ac] - blendedContrib[ac]);
    }

    // Current sell demand per sub-class from the engine's existing trades.
    const sellDemand = zeroByClass();
    for (const t of trades) {
      if (t.accountId !== A.id) continue;
      if (t.deltaUsd < 0) sellDemand[t.assetClass] += -t.deltaUsd;
    }

    for (const B of blendedFunds) {
      const decomp = effByFund.get(B.ticker.toUpperCase())!;
      const subClasses = (Object.keys(decomp) as AssetClass[]).filter(ac => (decomp[ac] ?? 0) > 0);

      // Demand that lands on B for each sub-class.
      const residual: Record<AssetClass, number> = zeroByClass();
      for (const ac of subClasses) {
        const w = decomp[ac] ?? 0;
        if (w <= 0) continue;
        residual[ac] = Math.max(0, sellDemand[ac] - nonBlendedSellable[ac]);
      }

      // Fund-level sale rate (binding sub-class wins).
      let r = 0;
      for (const ac of subClasses) {
        const w = decomp[ac] ?? 0;
        if (w <= 0) continue;
        const ratio = residual[ac] / (w * B.marketValue);
        if (ratio > r) r = ratio;
      }
      r = Math.min(1, r);

      // #301: never over-sell a sub-class A can't buy back. Its slice may at most
      // replace A's own planned sell of that class.
      let rCap = 1;
      for (const ac of subClasses) {
        const w = decomp[ac] ?? 0;
        if (w <= 0 || canRebuy(ac)) continue;
        rCap = Math.min(rCap, sellDemand[ac] / (w * B.marketValue));
      }
      if (rCap < r - EPSILON / B.marketValue) {
        r = Math.max(0, rCap);
        capped = true;
      }
      if (r * B.marketValue < strategy.minTradeUsd) continue;

      // Fund-level sale total — surfaced as an informational flag so the user
      // sees that this run touched a blended-fund position. Step 8.8 (issue #49)
      // provides the symmetric composite-buy mechanism, so a fund whose
      // composition still fits the household's buy direction gets replenished on
      // later rebalances rather than trending toward depletion.
      flags.push({
        kind: 'BLENDED_FUND_SOLD',
        accountId: A.id, ticker: B.ticker, amountUsd: r * B.marketValue,
      });

      // Emit forced sells and compensating buys per sub-class.
      for (const ac of subClasses) {
        const w = decomp[ac] ?? 0;
        if (w <= 0) continue;
        const forcedAmt = r * w * B.marketValue;
        // A class A can re-buy keeps the non-blended-first attribution: the fund
        // covers only the residual and any extra is bought back in place. A class
        // A can't re-buy is netted against A's whole planned sell of it (#301), so
        // the fund's slice replaces part of a non-blended sale instead of adding to it.
        const coverable = canRebuy(ac) ? residual[ac] : sellDemand[ac];
        const blendedPart = Math.min(coverable, forcedAmt);
        const overAmt = Math.max(0, forcedAmt - coverable);

        // Re-route the residual portion of the engine's existing sell trade to B
        // (so the resolver pins it to B's ticker rather than guessing). If the
        // existing sell trade is fully satisfied by non-blended capacity, no
        // re-route is needed — it routes to a non-blended ticker as before.
        if (blendedPart > EPSILON) {
          const nonBlendedPart = Math.max(0, sellDemand[ac] - blendedPart);
          // Find the engine's plain sell trade for this slot (one or none — Step 8
          // emits at most one per slot, and we haven't pushed any yet for this slot).
          const existingIdx = trades.findIndex(t =>
            t.accountId === A.id && t.assetClass === ac && t.deltaUsd < 0 && !t.forceTicker
          );
          if (existingIdx >= 0) {
            if (nonBlendedPart > EPSILON) {
              trades[existingIdx] = { ...trades[existingIdx], deltaUsd: -nonBlendedPart };
            } else {
              trades.splice(existingIdx, 1);
            }
          }
          trades.push({
            accountId: A.id, assetClass: ac, deltaUsd: -blendedPart,
            inTaxableAccount: inTaxable, forceTicker: B.ticker,
          });
        }

        // Over-sells: B forced to liquidate more of ac than the engine wanted.
        // Pair each over-sell with a compensating buy in the same slot. The buy
        // is tagged to exclude B from candidate tickers so the user actually
        // executes the buy-back against a different fund.
        if (overAmt > EPSILON) {
          trades.push({
            accountId: A.id, assetClass: ac, deltaUsd: -overAmt,
            inTaxableAccount: inTaxable, forceTicker: B.ticker,
          });
          if (effectiveAllowed[A.id]?.has(ac)) {
            trades.push({
              accountId: A.id, assetClass: ac, deltaUsd: overAmt,
              inTaxableAccount: inTaxable, excludeTickers: [B.ticker],
            });
          } else {
            flags.push({
              kind: 'BLENDED_FUND_OVERSELL',
              accountId: A.id, ticker: B.ticker, assetClass: ac, amountUsd: overAmt,
            });
          }
        }
      }

      // Decrement remaining demand seen by subsequent (smaller) blended funds.
      for (const ac of subClasses) {
        const w = decomp[ac] ?? 0;
        if (w <= 0) continue;
        const forcedAmt = r * w * B.marketValue;
        sellDemand[ac] = Math.max(0, sellDemand[ac] - Math.min(forcedAmt, sellDemand[ac]));
      }
    }

    // #301: a capped fund leaves part of a binding class's sell demand with no
    // holding to execute it. Trim each plain sell to what non-blended holdings can
    // deliver, then shrink A's plain buys so it still nets to newCash. Step 8.7's
    // own fund legs and buy-backs are left alone.
    if (capped) {
      for (let i = trades.length - 1; i >= 0; i--) {
        const t = trades[i];
        if (t.accountId !== A.id || t.deltaUsd >= 0 || t.forceTicker) continue;
        const executable = nonBlendedSellable[t.assetClass];
        if (-t.deltaUsd <= executable + EPSILON) continue;
        if (executable > EPSILON) trades[i] = { ...t, deltaUsd: -executable };
        else trades.splice(i, 1);
      }
      correctAccountNets(
        trades, [A], acct => acct.newCash ?? 0, strategy.minTradeUsd,
        t => !t.forceTicker && !t.excludeTickers,
      );
    }
  }

  return flags;
}

/**
 * Express a fund decomposition in the engine's *effective* class vocabulary —
 * the same lens rollup + consolidateParentClasses put holdings through — so a
 * composite buy's per-class deltas line up with the classes the trade list and
 * projected-value maps actually use.
 *
 *  • A parent-level slice (e.g. a TDF's US_TOTAL_MARKET sleeve) is redistributed
 *    into its children by defaultWeights when targeting is at the child level
 *    (mirror of rollup's redistribution).
 *  • A child-level slice folds into its parent when the strategy targets the
 *    parent (mirror of consolidateParentClasses).
 *  • Everything else passes through unchanged.
 */
function effectiveDecomposition(
  decomp: FundDecomposition,
  targets: Strategy['targets'],
): Partial<Record<AssetClass, number>> {
  const parentTargeted = (p: AssetClass) =>
    (targets[p] ?? 0) > 0 && childrenOf(p).every(c => (targets[c] ?? 0) === 0);

  const out: Partial<Record<AssetClass, number>> = {};
  const add = (ac: AssetClass, w: number) => { out[ac] = (out[ac] ?? 0) + w; };
  for (const [ac, w] of Object.entries(decomp) as [AssetClass, number][]) {
    if (!w || w <= 0) continue;
    const group = CLASS_HIERARCHY[ac];
    const parent = PARENT_CLASS[ac];
    if (group && !parentTargeted(ac)) {
      for (const child of group.children) add(child, w * (group.defaultWeights[child] ?? 0));
    } else if (parent && parentTargeted(parent)) {
      add(parent, w);
    } else {
      add(ac, w);
    }
  }
  return out;
}

/**
 * Step 8.8 — Composite-buy substitution for blended funds (issue #49).
 *
 * The buy-side mirror of Step 8.7: when an account's buy vector points in the
 * same direction as the composition of a blended fund the account ALREADY
 * HOLDS, one purchase of the fund can replace several per-class buys. Only
 * held funds with a known decomposition are candidates — the engine never
 * assumes outside knowledge of an account's fund menu.
 *
 * For a candidate fund with (effective, normalized) weights w and per-class
 * eligible buy demand b over the classes the fund covers (budget B = Σ b):
 *
 *  • A composite spend `s` delivers `s·w[ac]` of every covered class.
 *  • Residual demand `r[ac] = max(0, b[ac] − s·w[ac])` stays as individual buys,
 *    uniformly scaled by `λ = (B − s) / Σr` so total spend stays exactly B —
 *    the substitution is spend-neutral and per-account nets are untouched.
 *  • Classes the fund delivers beyond their demand (over-buys, including
 *    zero-demand slices like a TDF's cash sleeve) and classes whose residual
 *    buys get scaled down are both checked against the Step 8.6 target band:
 *    the class's projected household weight must stay within
 *    targetTolerance, OR move toward target, OR deviate from target by less
 *    than minTradeUsd (the same dust allowance Step 11 uses for 0%-target
 *    classes). No new tolerance knob.
 *  • Fit threshold: a substitution must fully collapse at least TWO individual
 *    buy legs and the composite itself must clear minTradeUsd — every accepted
 *    substitution strictly reduces the executed trade count.
 *
 * Candidate spends are the natural breakpoints (each leg's full-absorption
 * point b[ac]/w[ac], plus the full budget B), evaluated largest-first; among
 * funds, the one collapsing the most legs wins (tie → larger spend). Funds the
 * sell side (Step 8.7) touched this run are excluded — recommending a buy and
 * a sell of the same fund in one run would be contradictory. Runs after 8.6 /
 * 8.7, so trade-count minimization can never drop a single leg of a composite.
 */
function synthesizeCompositeBuys(
  accounts: Account[],
  positions: Position[],
  decompositions: Record<string, FundDecomposition>,
  trades: Trade[],
  currentValue: Record<AssetClass, number>,
  householdValue: number,
  strategy: Strategy,
): Flag[] {
  const flags: Flag[] = [];
  if (strategy.preferCompositeBuys === false || householdValue <= 0) return flags;

  interface Fit {
    ticker: string;
    s: number;                                     // composite spend (fund dollars)
    collapsed: number;                             // individual buy legs removed
    w: Partial<Record<AssetClass, number>>;        // normalized effective weights
    keptByClass: Record<AssetClass, number>;       // residual demand kept per class
    bByClass: Record<AssetClass, number>;          // eligible demand per class
  }

  for (const A of accounts) {
    if (A.locked) continue;
    const inTaxable = accountBucket(A.type) === 'TAXABLE';

    // Funds Step 8.7 force-sold in this account this run are not buy candidates.
    const soldHere = new Set(
      trades
        .filter(t => t.accountId === A.id && t.deltaUsd < 0 && t.forceTicker)
        .map(t => t.forceTicker!.toUpperCase()),
    );

    // Candidates: blended funds already held in A, decomposition known, not locked,
    // not sold this run. Deduped by ticker; larger holdings evaluated first only
    // for deterministic ordering — selection is by fit, not size.
    const seen = new Set<string>();
    const candidates = positions
      .filter(p => {
        const key = p.ticker.toUpperCase();
        if (p.accountId !== A.id || p.locked) return false;
        if (!decompositions[key] || soldHere.has(key) || seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => b.marketValue - a.marketValue)
      .map(p => p.ticker);

    while (candidates.length > 0) {
      // Household projected value per class under the current trade list.
      const projVal = { ...currentValue };
      for (const t of trades) projVal[t.assetClass] += t.deltaUsd;

      let best: Fit | null = null;

      for (const ticker of candidates) {
        const raw = effectiveDecomposition(decompositions[ticker.toUpperCase()]!, strategy.targets);
        const wTotal = Object.values(raw).reduce((s, v) => s + (v ?? 0), 0);
        if (wTotal <= EPSILON) continue;
        const w: Partial<Record<AssetClass, number>> = {};
        for (const [ac, v] of Object.entries(raw) as [AssetClass, number][]) w[ac] = v / wTotal;

        // Eligible buy demand: plain buys in A for classes the fund covers. Forced
        // trades (composite legs, 8.7 routing) and buys that exclude this fund
        // (8.7 compensating buy-backs) are never substituted.
        const b = zeroByClass();
        for (const t of trades) {
          if (t.accountId !== A.id || t.deltaUsd <= 0 || t.forceTicker) continue;
          if ((t.excludeTickers ?? []).some(x => x.toUpperCase() === ticker.toUpperCase())) continue;
          if ((w[t.assetClass] ?? 0) > 0) b[t.assetClass] += t.deltaUsd;
        }
        const legs = ALL_ASSET_CLASSES.filter(ac => b[ac] > EPSILON);
        if (legs.length < 2) continue;                 // can't collapse two legs
        const budget = legs.reduce((s, ac) => s + b[ac], 0);

        // Natural spend breakpoints: each leg's full-absorption point, plus the
        // full budget. Largest feasible wins.
        const spends = [...new Set(
          [budget, ...legs.map(ac => b[ac] / w[ac]!)].filter(s => s <= budget + EPSILON),
        )].sort((x, y) => y - x);

        for (const s of spends) {
          if (s < strategy.minTradeUsd) break;         // sorted desc — all smaller fail too

          // Residuals and the uniform spend-neutral shrink factor.
          const covered = Object.keys(w) as AssetClass[];
          const r = zeroByClass();
          let sumR = 0;
          for (const ac of covered) {
            r[ac] = Math.max(0, b[ac] - s * w[ac]!);
            sumR += r[ac];
          }
          const lambda = sumR > EPSILON ? Math.max(0, Math.min(1, (budget - s) / sumR)) : 0;

          // Band check on every class the substitution perturbs.
          let feasible = true;
          const kept = zeroByClass();
          for (const ac of covered) {
            kept[ac] = lambda * r[ac];
            const diff = s * w[ac]! + kept[ac] - b[ac];
            if (Math.abs(diff) <= EPSILON) continue;
            const targetVal = strategy.targets[ac] * householdValue;
            const oldDev = Math.abs(projVal[ac] - targetVal);
            const newDev = Math.abs(projVal[ac] + diff - targetVal);
            const bandUsd = targetTolerance(ac, strategy) * householdValue;
            if (newDev > bandUsd + EPSILON && newDev > oldDev + EPSILON && newDev >= strategy.minTradeUsd) {
              feasible = false;
              break;
            }
          }
          if (!feasible) continue;

          // Every kept residual leg must remain executable (≥ minTradeUsd).
          let collapsed = 0;
          for (const ac of legs) {
            if (kept[ac] <= EPSILON) { collapsed++; continue; }
            if (kept[ac] < strategy.minTradeUsd) { feasible = false; break; }
          }
          if (!feasible || collapsed < 2) continue;

          if (
            best === null ||
            collapsed > best.collapsed ||
            (collapsed === best.collapsed && s > best.s + EPSILON)
          ) {
            best = { ticker, s, collapsed, w, keptByClass: kept, bByClass: b };
          }
          break;                                       // largest feasible spend for this fund
        }
      }

      if (!best) break;

      // Commit: scale (or remove) the substituted individual buys, then emit the
      // composite legs pinned to the fund. The resolver merges the legs into one
      // "buy $s of <ticker>" ResolvedTrade with the sub-class breakdown.
      for (let i = trades.length - 1; i >= 0; i--) {
        const t = trades[i];
        if (t.accountId !== A.id || t.deltaUsd <= 0 || t.forceTicker) continue;
        if ((t.excludeTickers ?? []).some(x => x.toUpperCase() === best!.ticker.toUpperCase())) continue;
        const bAC = best.bByClass[t.assetClass];
        if (!(bAC > EPSILON) || !((best.w[t.assetClass] ?? 0) > 0)) continue;
        const factor = best.keptByClass[t.assetClass] / bAC;
        const newDelta = t.deltaUsd * factor;
        if (newDelta <= EPSILON) trades.splice(i, 1);
        else trades[i] = { ...t, deltaUsd: newDelta };
      }
      for (const [ac, weight] of Object.entries(best.w) as [AssetClass, number][]) {
        const legUsd = best.s * weight;
        if (legUsd <= EPSILON) continue;
        trades.push({
          accountId: A.id, assetClass: ac, deltaUsd: legUsd,
          inTaxableAccount: inTaxable, forceTicker: best.ticker,
        });
      }
      flags.push({
        kind: 'BLENDED_FUND_BOUGHT',
        accountId: A.id, ticker: best.ticker, amountUsd: best.s,
      });
      candidates.splice(candidates.indexOf(best.ticker), 1);
    }
  }

  return flags;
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
function surfaceIdleCash(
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
function buildResult(fields: {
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

export function rebalance(
  accounts: Account[],
  positions: Position[],
  strategy: Strategy,
  tickerOverrides: Record<string, AssetClass> = {},
  decompositions: Record<string, FundDecomposition> = {},
  freeCash: number = 0,
  plannedWithdrawal: number = 0,
): RebalanceResult {
  const classify = makeClassifier(tickerOverrides);

  // Issue #215 — treat a held broad fund (total-market, broad bond, developed-intl,
  // alternatives) as an implicit single-sleeve blended fund so it flows through the
  // existing blended-fund machinery instead of having a lone cap/sector sleeve trade
  // pinned to it with a misleading label. Explicit decompositions always win; leaf
  // classifications get nothing. No-ops (same reference) for portfolios that hold no
  // parent-classified funds, so simple portfolios are unchanged. Uses the original
  // (pre-tax-scaling) positions — synthesis keys on ticker, not value.
  // Blended-fund weights are normalized to sum to 1 first (#321).
  decompositions = synthesizeImplicitDecompositions(positions, normalizeDecompositions(decompositions), classify);

  // Normalize targets to a complete map over ALL_ASSET_CLASSES. A class omitted
  // from strategy.targets means a 0% allocation; without this, reading an absent
  // key yields `undefined`, and `Math.abs(weight - undefined)` is NaN — which would
  // poison the tolerance check, target sizing, and placement scale, silently zeroing
  // out every trade. Schema-parsed strategies are always complete (Zod fills 0
  // defaults); this guards engine callers that build a partial targets object.
  strategy = {
    ...strategy,
    targets: Object.fromEntries(
      ALL_ASSET_CLASSES.map(ac => [ac, strategy.targets[ac] ?? 0]),
    ) as Record<AssetClass, number>,
  };

  const flags: Flag[] = [];

  // Are we in drawdown mode? A planned withdrawal or any forced RMD turns the run
  // into a net cash-raising rebalance. This disables the within-tolerance skip
  // below so the engine actually sells down to the (reduced) post-withdrawal
  // targets rather than leaving balanced classes untouched.
  const inDrawdown = plannedWithdrawal > EPSILON || accounts.some(a => (a.rmdDueUsd ?? 0) > 0);
  // Per-account dollars withdrawn (RMD + discretionary), surfaced in the result.
  // A transfer *out* of the account (issues #84/#87).
  const withdrawalByAccount: Record<string, number> = {};

  // Per-account in-account idle cash (the user-provided `newCash`), captured
  // BEFORE Steps 0a/0b mutate `accounts`. Deploying it is an intra-account
  // conversion (balance-neutral), so it is NOT a transfer — it surfaces under CASH
  // in the per-account "Before" breakdown but contributes nothing to the Net
  // (issues #84/#87). Distinct from depositByAccount below.
  const idleCashByAccount: Record<string, number> = {};
  for (const a of accounts) idleCashByAccount[a.id] = a.newCash ?? 0;

  // Per-account household free cash deposited into the account (Step 0b below). A
  // transfer *into* the account — new external money that changes the balance.
  const depositByAccount: Record<string, number> = {};

  // Step 0a — Drawdown: raise the withdrawal (Σ RMD + the additional amount) by
  // assigning a NEGATIVE net flow to the chosen accounts. A withdrawal is just a
  // negative newCash — Principle #3 (per-account net = newCash) already supports
  // it, and Step 8.5's net-correction enforces it exactly. The class-level split
  // is left to greedyPlace targeting the reduced post-withdrawal weights, which is
  // what keeps the sells allocation-preserving; account selection is controlled
  // entirely by which accounts receive the negative newCash (RMD-first, then
  // priority order). sellable = unlocked, mapped position value (the only
  // holdings the engine can actually trade to raise cash). Blended funds (issue
  // #40) count toward sellable — they're sold as a unit, with the proportional
  // sub-class deltas synthesized by Step 8.7 below.
  //
  // Runs BEFORE the deposit pass so free cash can offset the resulting sells
  // (minimizing net cash movement — see Step 0b).
  if (inDrawdown) {
    const sellable: Record<string, number> = {};
    for (const a of accounts) sellable[a.id] = 0;
    for (const pos of positions) {
      if (pos.locked) continue;
      const acct = accounts.find(a => a.id === pos.accountId);
      if (!acct || acct.locked) continue;
      if (decompositions[pos.ticker.toUpperCase()]) {
        // Blended fund — sellable as a whole; Step 8.7 enforces proportionality.
        sellable[pos.accountId] += pos.marketValue;
        continue;
      }
      if (classify(pos.ticker) === null) continue;            // unmapped — not tradeable
      sellable[pos.accountId] += pos.marketValue;
    }
    const { alloc, flags: withdrawalFlags } = computeWithdrawalAllocations(accounts, sellable, plannedWithdrawal);
    flags.push(...withdrawalFlags);
    Object.assign(withdrawalByAccount, alloc);
    accounts = accounts.map(a =>
      alloc[a.id] !== undefined
        ? { ...a, newCash: (a.newCash ?? 0) - alloc[a.id] }
        : a,
    );
  }

  // Step 0b — Distribute household free cash to deposit-eligible accounts.
  // Concentrate-then-spill (backlog #37): deploy the cash into the single
  // largest-capacity eligible account first, spilling to the next only when that
  // account's depositLimitUsd cap is reached. This minimizes the number of
  // accounts touched (PRINCIPLES.md #10/#11) — spreading cash pro-rata would
  // force every funded account to a net buy without improving the allocation,
  // since greedyPlace already places each class in its tax-correct account.
  //
  // Deposits and withdrawals are independent passes that net through each
  // account's newCash (issue #14 review). Capacity ordering adds back any
  // withdrawal allocation so deposit routing is identical to a no-withdrawal run
  // — a withdrawing account is still ranked by its real (pre-withdrawal) size.
  //
  // Whatever can't be placed (free cash exceeds the sum of all caps) surfaces as
  // EXCESS_CASH. Locked accounts and accounts with acceptsDeposits === false are
  // excluded; an account with depositLimitUsd === 0 is treated as closed.
  if (freeCash > 0) {
    const baseValue: Record<string, number> = {};
    for (const acct of accounts) baseValue[acct.id] = (acct.newCash ?? 0) + (withdrawalByAccount[acct.id] ?? 0);
    for (const pos of positions) baseValue[pos.accountId] = (baseValue[pos.accountId] ?? 0) + pos.marketValue;

    const eligible = accounts.filter(a =>
      !a.locked &&
      a.acceptsDeposits !== false &&
      (a.depositLimitUsd === undefined || a.depositLimitUsd > 0),
    );

    if (eligible.length === 0) {
      flags.push({ kind: 'EXCESS_CASH', amountUsd: freeCash });
    } else {
      // Largest capacity first; tie-break by id for determinism.
      const order = [...eligible]
        .sort((a, b) => (baseValue[b.id] ?? 0) - (baseValue[a.id] ?? 0) || a.id.localeCompare(b.id))
        .map(a => a.id);
      const capOf: Record<string, number> = {};
      for (const a of eligible) capOf[a.id] = a.depositLimitUsd ?? Infinity;

      const { alloc, residual } = fillOrdered(order, id => capOf[id], freeCash);

      if (residual > 0) flags.push({ kind: 'EXCESS_CASH', amountUsd: residual });
      // Record the deposit (transfer in) per account before folding it into newCash.
      for (const id of Object.keys(alloc)) {
        if (alloc[id] > EPSILON) depositByAccount[id] = alloc[id];
      }
      accounts = accounts.map(a =>
        alloc[a.id] !== undefined
          ? { ...a, newCash: (a.newCash ?? 0) + alloc[a.id] }
          : a,
      );
    }
  }

  // ── Tax adjustment (issue #7) ──────────────────────────────────────────────
  //
  // When enabled, scale positions and newCash to after-tax dollars so the rest
  // of the engine pipeline (rollup, drift, target sizing, placement, trades)
  // runs in TA space. We also keep a nominal rollup snapshot taken from the
  // original inputs so the result can expose nominal currentWeights and
  // projected weights alongside the TA view, and so trade deltas can be
  // converted back to nominal at the end via the per-(account, direction)
  // factor in taCtx.
  const ta = strategy.taxAdjustment;
  const taEnabled = ta?.enabled === true;
  let taCtx: TaxAdjustContext | null = null;
  let originalAccounts: Account[] = accounts;
  let originalPositions: Position[] = positions;
  let nominalCurrentValue: Record<AssetClass, number> | null = null;
  let nominalHouseholdValue: number | null = null;
  let nominalValueByAccount: Record<string, Record<AssetClass, number>> | null = null;
  let originalNewCash: Record<string, number> = {};
  if (taEnabled) {
    for (const a of accounts) originalNewCash[a.id] = a.newCash ?? 0;
    // Nominal snapshot for the result API (currentWeights, projectedWeights).
    const nomRoll = rollup(accounts, positions, classify, decompositions);
    consolidateParentClasses(strategy.targets, nomRoll.currentValue, nomRoll.currentValueByAccount, nomRoll.lockedValueByAccount, nomRoll.blendedValueByAccount);
    nominalCurrentValue = nomRoll.currentValue;
    nominalHouseholdValue = nomRoll.householdValue;

    // Emit MISSING_COST_BASIS for each taxable position lacking usable basis.
    // The engine falls back to B = V (no haircut) for these, so the run still
    // succeeds — the flag is purely advisory.
    for (const m of findMissingCostBasis(accounts, positions)) {
      flags.push({ kind: 'MISSING_COST_BASIS', accountId: m.accountId, ticker: m.ticker });
    }

    nominalValueByAccount = nomRoll.currentValueByAccount;
    taCtx = buildTaxAdjustContext(accounts, positions, ta!);
    accounts  = taCtx.scaledAccounts;
    positions = taCtx.scaledPositions;
  }

  const {
    householdValue, currentValue, currentValueByAccount,
    accountValues, lockedValueByAccount, blendedValueByAccount, unmappedTickers,
  } = rollup(accounts, positions, classify, decompositions);

  // Parent-class consolidation (issue #36).
  // When a parent class is the target level (parent target > 0, all children = 0),
  // child-class holdings should count toward the parent rather than appearing as
  // unsolicited positions. Example: user holds GLD (PRECIOUS_METALS) and targets
  // ALTERNATIVES: 2.5% — after consolidation, GLD's value counts as ALTERNATIVES.
  consolidateParentClasses(
    strategy.targets,
    currentValue, currentValueByAccount, lockedValueByAccount, blendedValueByAccount,
  );
  if (taCtx && nominalValueByAccount) {
    taCtx.slotTaf = buildSlotTaf(accounts, nominalValueByAccount, currentValueByAccount, taCtx.contribTaf);
  }

  // Blended-fund value (issue #40) is always tradeable as a whole. rollup adds
  // it to lockedValueByAccount so callers that don't know about #40 still see
  // immovability; we subtract it back out here so the engine's free-capacity
  // math sees the value as available. The 5/25 tolerance band + non-blended-
  // first attribution in Step 8.7 prevent gratuitous liquidation when the drift
  // doesn't actually demand it. pos.locked = true is the per-position escape
  // hatch for "don't touch this specific holding."
  const effectiveLocked: Record<string, Record<AssetClass, number>> = {};
  for (const acct of accounts) {
    effectiveLocked[acct.id] = zeroByClass();
    for (const ac of ALL_ASSET_CLASSES) {
      const locked = lockedValueByAccount[acct.id][ac] ?? 0;
      const blended = blendedValueByAccount[acct.id][ac] ?? 0;
      effectiveLocked[acct.id][ac] = Math.max(0, locked - blended);
    }
  }

  for (const ticker of unmappedTickers) {
    flags.push({ kind: 'UNMAPPED_HOLDING', ticker });
  }

  if (householdValue === 0) {
    const zeros = zeroByClass();
    const nativeValueByAccount = nativeAllocationByAccount(originalAccounts, originalPositions, classify, decompositions);
    return buildResult({
      strategy,
      householdValue: 0,
      currentWeights: zeros,
      targetWeights: strategy.targets,
      projectedWeights: zeros,
      currentValueByAccount,
      nativeValueByAccount,
      projectedNativeValueByAccount: projectedNativeAllocationByAccount(nativeValueByAccount, [], classify, decompositions),
      withdrawalByAccount,
      depositByAccount,
      trades: [],
      // Shared advisory-flag derivation (#128). Empty trades → no trade-derived
      // advisories, but routing every path through deriveAdvisoryFlags keeps the
      // early returns from silently skipping a future flag (the #114 failure mode).
      flags: [...flags, ...deriveAdvisoryFlags({
        trades: [], accounts, originalPositions, classify, decompositions, avoidableSells: [],
      })],
    });
  }

  // Step 1 — Current weights (locked positions/accounts still count in weights).
  const currentWeights = Object.fromEntries(
    ALL_ASSET_CLASSES.map(ac => [ac, currentValue[ac] / householdValue]),
  ) as Record<AssetClass, number>;

  // Step 2 — Tolerance check (Bogleheads 5/25 rule).
  // A class is within tolerance when drift is within the *tighter* of the two bands:
  //   absolute (toleranceAbs) or relative (toleranceRel × target).
  // For small targets the relative band fires first; for large targets the absolute band wins.
  //
  // Skipped entirely in drawdown mode: raising cash means we must sell down to the
  // reduced post-withdrawal targets, so no class may be frozen as "close enough."
  // With withinTolerance empty, every class participates in placement and the net
  // per account (= the negative newCash from Step 0.5) is realized as sells.
  const withinTolerance = new Set<AssetClass>();
  if (!inDrawdown) {
    for (const ac of ALL_ASSET_CLASSES) {
      if (Math.abs(currentWeights[ac] - strategy.targets[ac]) <= effectiveTolerance(ac, strategy)) {
        withinTolerance.add(ac);
        flags.push({ kind: 'WITHIN_TOLERANCE', assetClass: ac });
      }
    }
  }

  // Idle and deposited cash the run could invest (#299). It sits outside every
  // class's currentValue, so the tolerance check above never sees it: a portfolio
  // whose holdings are all in band can still carry cash that must land somewhere
  // (Principle 5). Only unlocked accounts can deploy their cash.
  const deployableCash = accounts
    .filter(a => !a.locked)
    .reduce((s, a) => s + Math.max(0, a.newCash ?? 0), 0);

  if (
    withinTolerance.size === ALL_ASSET_CLASSES.length &&
    (deployableCash < strategy.minTradeUsd || deployableCash <= EPSILON)
  ) {
    // No trades, but idle/free cash still belongs in the breakdowns (issue #83).
    // With nothing to deploy (cash below the minimum trade), projected == before —
    // the cash stays visible as CASH.
    const nativeValueByAccount = nativeAllocationByAccount(originalAccounts, originalPositions, classify, decompositions);
    const projectedNativeValueByAccount = projectedNativeAllocationByAccount(nativeValueByAccount, [], classify, decompositions);
    const adjustedWeights = surfaceIdleCash(
      originalAccounts, idleCashByAccount, depositByAccount,
      nativeValueByAccount, projectedNativeValueByAccount,
      currentValueByAccount, [], currentWeights, householdValue,
    );
    return buildResult({
      strategy,
      householdValue,
      currentWeights: adjustedWeights,
      targetWeights: strategy.targets,
      projectedWeights: adjustedWeights,
      currentValueByAccount,
      nativeValueByAccount,
      projectedNativeValueByAccount,
      withdrawalByAccount,
      depositByAccount,
      trades: [],
      // Shared advisory-flag derivation (#128). No trades here, so this yields no
      // trade-derived advisories — but going through the same function as the main
      // path is the structural guarantee against a dropped flag (#114).
      flags: [...flags, ...deriveAdvisoryFlags({
        trades: [], accounts, originalPositions, classify, decompositions, avoidableSells: [],
      })],
    });
  }

  // Step 3 — Target dollar values (based on full household value including locked).
  const targetValue = Object.fromEntries(
    ALL_ASSET_CLASSES.map(ac => [ac, strategy.targets[ac] * householdValue]),
  ) as Record<AssetClass, number>;

  // Step 4 — Compute free (tradeable) capacity per account.
  //
  // For each account slot (acct, ac), the "frozen" amount is:
  //   - locked account:         entire currentValueByAccount[acct][ac]  (no trading at all)
  //   - within-tolerance class: entire currentValueByAccount[acct][ac]  (class is fine, don't touch)
  //   - otherwise:              only the sum of individually-locked positions in this slot
  //
  // freeCapacity[acct] = accountValues[acct] − Σ_ac frozenAmount[acct][ac]
  //
  // This guarantees Σ_ac trade_delta[acct][ac] = freeCapacity[acct] − freeCapacity[acct] = 0
  // per account (excluding new-cash deployment), so trades are balance-preserving.

  const freeCapacity: Record<string, number> = {};
  // Per-slot unlocked current: the portion of currentValueByAccount that can be traded.
  const unlockedCurrent: Record<string, Record<AssetClass, number>> = {};

  for (const acct of accounts) {
    unlockedCurrent[acct.id] = zeroByClass();

    if (acct.locked) {
      // Locked account: zero tradeable capacity; all positions frozen.
      freeCapacity[acct.id] = 0;
      // unlockedCurrent stays 0 — trades will be skipped anyway.
      continue;
    }

    let frozen = 0;
    for (const ac of ALL_ASSET_CLASSES) {
      const current = currentValueByAccount[acct.id][ac];
      if (withinTolerance.has(ac)) {
        // Entire class is frozen at current value — no trades wanted here.
        frozen += current;
        unlockedCurrent[acct.id][ac] = 0;
      } else {
        // Only individually-locked positions are frozen.
        const lockedPos = effectiveLocked[acct.id][ac];
        frozen += lockedPos;
        unlockedCurrent[acct.id][ac] = current - lockedPos;
      }
    }
    freeCapacity[acct.id] = Math.max(0, accountValues[acct.id] - frozen);
  }

  // Step 4b — Static bucket occupants (#199): per account, the frozen value the
  // loop above excluded from free capacity, itemized so a PLACEMENT_SPILLOVER
  // flag can say what fills the preferred bucket. Mirrors the freeze exactly:
  //   locked account → its whole balance; in-band class → its whole current value
  //   (any locked positions in it included, not double-listed); OOT class → its
  //   individually-locked value, labeled with the locked tickers that map to it.
  // Ticker labels are best-effort (classify + one hierarchy hop for the rollup
  // child-split / parent consolidation); dollars always come from the same maps
  // the capacity math used.
  const lockedPositionsByAccount: Record<string, Position[]> = {};
  for (const pos of positions) {
    if (pos.locked) (lockedPositionsByAccount[pos.accountId] ??= []).push(pos);
  }
  const tickerMapsToClass = (ticker: string, ac: AssetClass): boolean => {
    const decomp = decompositions[ticker.toUpperCase()];
    const base = decomp ? (Object.keys(decomp) as AssetClass[]) : [classify(ticker)];
    return base.some(c => c !== null && (c === ac || PARENT_CLASS[c] === ac || PARENT_CLASS[ac] === c));
  };
  const staticOccupants: Record<string, SpilloverOccupant[]> = {};
  for (const acct of accounts) {
    const entries: SpilloverOccupant[] = [];
    if (acct.locked) {
      if (accountValues[acct.id] > EPSILON) {
        entries.push({ kind: 'LOCKED_ACCOUNT', accountId: acct.id, amountUsd: accountValues[acct.id] });
      }
    } else {
      for (const ac of ALL_ASSET_CLASSES) {
        if (withinTolerance.has(ac)) {
          const current = currentValueByAccount[acct.id][ac];
          if (current > EPSILON) entries.push({ kind: 'HELD_IN_BAND', assetClass: ac, amountUsd: current });
        } else {
          const lockedUsd = effectiveLocked[acct.id][ac];
          if (lockedUsd > EPSILON) {
            const tickers = [...new Set(
              (lockedPositionsByAccount[acct.id] ?? [])
                .filter(p => tickerMapsToClass(p.ticker, ac))
                .map(p => p.ticker),
            )];
            entries.push({ kind: 'LOCKED_POSITION', assetClass: ac, tickers, amountUsd: lockedUsd });
          }
        }
      }
    }
    staticOccupants[acct.id] = entries;
  }

  // Step 5 — Scale out-of-tolerance targets to exactly fill total free capacity.
  //
  // Sum of OOT target values ≠ total free capacity in general (tolerance offsets the
  // current values from their targets, and locked accounts remove capacity). Scaling
  // preserves relative proportions while ensuring the placed total equals the available
  // capacity, so net trade deltas balance to 0 per account.
  //
  // Immovable correction: positions in locked accounts and individually-locked positions
  // in non-locked accounts cannot be changed by any trade. Only (target − immovable)
  // needs to be supplied via trades; the rest is already on the books. Without this
  // subtraction, classes with locked-but-underweight positions are over-bought, causing
  // projectedWeights to exceed targets by exactly the immovable amount.

  const immovableByClass = zeroByClass();
  for (const acct of accounts) {
    for (const ac of ALL_ASSET_CLASSES) {
      if (withinTolerance.has(ac)) continue;
      immovableByClass[ac] += acct.locked
        ? (currentValueByAccount[acct.id]?.[ac] ?? 0)
        : (effectiveLocked[acct.id]?.[ac] ?? 0);
    }
  }

  const totalFreeCapacity = Object.values(freeCapacity).reduce((a, b) => a + b, 0);
  const totalOOTTarget = ALL_ASSET_CLASSES
    .filter(ac => !withinTolerance.has(ac))
    .reduce((s, ac) => s + Math.max(0, targetValue[ac] - immovableByClass[ac]), 0);

  const scale = totalOOTTarget > 0 ? totalFreeCapacity / totalOOTTarget : 0;
  const desiredOOT = (ac: AssetClass) => Math.max(0, targetValue[ac] - immovableByClass[ac]);

  // Per-class scale actually applied (also read by the PROJECTED_OFF_TARGET check).
  // A uniform `scale` is right when free capacity falls short (every OOT class gives
  // up proportionally). A *surplus* is different (#252): it is mostly the shortfall
  // of underweight in-band classes, frozen below target, and scaling it across every
  // OOT class pushes an overweight class further above target — with idle cash
  // (CASH, 0% target) as the only other OOT class, the overweight class absorbs all
  // of it. So a surplus is routed, in order, to:
  //   1. every OOT class at exactly its desired value (classScale 1) — an underweight
  //      OOT class absorbs the surplus only up to its target, never past it (#298);
  //   2. then underweight in-band classes, as buy-only top-ups capped at each one's
  //      shortfall (their frozen holdings are never sold) — `inBandBuys`;
  //   3. anything left over, scaled across all OOT classes as before.
  // Because Σ targets = 1, the surplus after tier 1 equals the in-band classes' net
  // shortfall, so tier 3 only sees rounding or a target set that misses 100%.
  // With no OOT target at all (every class in band, or only a 0%-target class out of
  // band) the whole free capacity is idle/new cash, and it goes to the in-band
  // top-ups (#299); tier 3 then has nothing to scale across.
  const classScale = Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, scale])) as Record<AssetClass, number>;
  const inBandBuys = zeroByClass();
  const surplus = totalFreeCapacity - totalOOTTarget;
  if (surplus > EPSILON) {
    const oot = ALL_ASSET_CLASSES.filter(ac => !withinTolerance.has(ac));
    let remaining = surplus;
    for (const ac of oot) classScale[ac] = 1;
    const shortfall = Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [
      ac,
      withinTolerance.has(ac) ? Math.max(0, targetValue[ac] - currentValue[ac]) : 0,
    ])) as Record<AssetClass, number>;
    const shortfallTotal = Object.values(shortfall).reduce((a, b) => a + b, 0);
    if (shortfallTotal > EPSILON) {
      const fill = Math.min(remaining, shortfallTotal);
      for (const ac of ALL_ASSET_CLASSES) inBandBuys[ac] = fill * (shortfall[ac] / shortfallTotal);
      remaining -= fill;
    }
    if (remaining > EPSILON && totalOOTTarget > 0) {
      for (const ac of oot) classScale[ac] = 1 + remaining / totalOOTTarget;
    }
  }

  const adjustedTarget = Object.fromEntries(
    ALL_ASSET_CLASSES.map(ac => [
      ac,
      withinTolerance.has(ac) ? inBandBuys[ac] : desiredOOT(ac) * classScale[ac],
    ]),
  ) as Record<AssetClass, number>;

  // Step 6 — Derive per-account effective allowed classes.
  //           Priority: allowedAssetClasses (explicit) > availableTickers (derived) > unrestricted.
  //           Only for non-locked accounts (locked accounts don't participate).
  //
  //           Restrictions are matched through the class hierarchy (#303): a list
  //           written at the parent level (the UI's default 401k list allows
  //           FIXED_INCOME, DEVELOPED_INTL) also allows that parent's children, so
  //           child-level targets can still land there, and an allowed child also
  //           allows its parent. Only one hop each way — allowing a child does not
  //           allow its siblings. A ticker on the fund menu contributes its class
  //           and, for a blended fund, every class in its decomposition.
  const nonLockedAccounts = accounts.filter(a => !a.locked);
  const withHierarchy = (classes: Iterable<AssetClass>): Set<AssetClass> => {
    const listed = [...classes];
    const out = new Set(listed);
    for (const ac of listed) {
      for (const child of childrenOf(ac)) out.add(child);
      const parent = PARENT_CLASS[ac];
      if (parent) out.add(parent);
    }
    return out;
  };
  const effectiveAllowed: Record<string, Set<AssetClass>> = {};
  for (const acct of nonLockedAccounts) {
    if (acct.allowedAssetClasses !== undefined) {
      effectiveAllowed[acct.id] = withHierarchy(acct.allowedAssetClasses);
    } else if (acct.availableTickers === undefined) {
      effectiveAllowed[acct.id] = new Set(ALL_ASSET_CLASSES);
    } else {
      const listed = new Set<AssetClass>();
      for (const ticker of acct.availableTickers) {
        const ac = classify(ticker);
        if (ac !== null) listed.add(ac);
        const decomp = decompositions[ticker.toUpperCase()];
        if (decomp) {
          for (const [dac, w] of Object.entries(decomp) as [AssetClass, number][]) {
            if (w > 0) listed.add(dac);
          }
        }
      }
      effectiveAllowed[acct.id] = withHierarchy(listed);
    }
  }

  // Step 7 — Placement-aware location (runs only on non-locked accounts & OOT classes).
  const { targetLocation, placementFlags } = greedyPlace(
    nonLockedAccounts,
    freeCapacity,
    adjustedTarget,
    effectiveAllowed,
    strategy,
    { allAccounts: accounts, staticOccupants },
  );
  flags.push(...placementFlags);

  // Step 7.5 — Per-account net-zero enforcement.
  //
  // greedyPlace guarantees Σ_ac targetLocation[acct][ac] ≤ freeCapacity[acct], but when
  // NO_ELIGIBLE_ACCOUNT fires the unplaced dollars are never assigned to any account,
  // leaving some accounts with a gap (placed total < freeCapacity). Without correction
  // those accounts produce net-negative trades — selling assets with no intra-account buy
  // to absorb the proceeds, implying cash that must leave the account. For tax-advantaged
  // accounts (Roth, 401k) that cash can't simply be redeployed elsewhere.
  //
  // Fix: distribute the gap back proportionally to the account's own OOT unlocked
  // holdings. This tells step 8 "sell less of what you already own" rather than
  // generating an unmatched sell that would require an external cash transfer.
  for (const acct of nonLockedAccounts) {
    const placed = ALL_ASSET_CLASSES.reduce(
      (s, ac) => s + (targetLocation[acct.id][ac] ?? 0), 0,
    );
    const gap = freeCapacity[acct.id] - placed;
    if (gap < EPSILON) continue;

    const totalOOT = ALL_ASSET_CLASSES.reduce(
      (s, ac) => s + unlockedCurrent[acct.id][ac], 0,
    );
    if (totalOOT < EPSILON) continue;

    for (const ac of ALL_ASSET_CLASSES) {
      targetLocation[acct.id][ac] += gap * (unlockedCurrent[acct.id][ac] / totalOOT);
    }
  }

  // Step 7.7 — Tax-advantaged-first rebalancing (backlog #3 / issue #4).
  //
  // By default, exhaust rebalancing inside tax-advantaged accounts before any
  // taxable sale — redirectTaxableSells moves taxable equity sells into TA
  // accounts via balance-preserving swaps. Set strategy.preferTaxAdvantagedRebalance
  // = false to opt out.
  //
  // When the preference is OFF we run the redirect on a throwaway clone purely to
  // measure how much taxable selling it *would* have eliminated, then surface that
  // per (account, class) as TAXABLE_REBALANCE_AVOIDABLE — telling the user the
  // capital gains are avoidable if they re-enable the preference.
  const preferTA = strategy.preferTaxAdvantagedRebalance !== false;
  const avoidableSells: { accountId: string; assetClass: AssetClass; amountUsd: number }[] = [];

  if (preferTA) {
    redirectTaxableSells(
      nonLockedAccounts, unlockedCurrent, targetLocation, effectiveAllowed, strategy,
    );
  } else {
    const clone: Record<string, Record<AssetClass, number>> = {};
    for (const id of Object.keys(targetLocation)) clone[id] = { ...targetLocation[id] };
    redirectTaxableSells(
      nonLockedAccounts, unlockedCurrent, clone, effectiveAllowed, strategy,
    );
    for (const acct of nonLockedAccounts) {
      if (accountBucket(acct.type) !== 'TAXABLE') continue;
      for (const ac of ALL_ASSET_CLASSES) {
        const sellNow   = unlockedCurrent[acct.id][ac] - targetLocation[acct.id][ac];
        const sellAfter = unlockedCurrent[acct.id][ac] - clone[acct.id][ac];
        const reduction = sellNow - sellAfter;
        if (reduction > strategy.minTradeUsd) {
          avoidableSells.push({ accountId: acct.id, assetClass: ac, amountUsd: reduction });
        }
      }
    }
  }

  // Step 8 — Compute raw trades (before minTradeUsd filtering is balanced out).
  //   delta = targetLocation[acct][ac] − unlockedCurrent[acct][ac]
  //   After step 7.5, Σ_ac targetLocation[acct][ac] = freeCapacity[acct]
  //                                                  = Σ_{OOT ac} unlockedCurrent[acct][ac] + newCash
  //   so the pre-filter net delta per account equals newCash.
  //
  //   However, minTradeUsd filtering can drop small trades on one side of the ledger
  //   without dropping the matching trade on the other side, re-introducing a net imbalance.
  //   Step 8.5 corrects this after filtering.

  const rawTrades = [];
  for (const acct of nonLockedAccounts) {
    const inTaxable = accountBucket(acct.type) === 'TAXABLE';
    for (const ac of ALL_ASSET_CLASSES) {
      // In-band classes trade only as #252 buy-only top-ups (unlockedCurrent is 0
      // for them, so the delta below can only be a buy).
      if (withinTolerance.has(ac) && inBandBuys[ac] <= EPSILON) continue;
      const current = unlockedCurrent[acct.id][ac];
      const target  = targetLocation[acct.id]?.[ac] ?? 0;
      const delta   = target - current;
      if (Math.abs(delta) < strategy.minTradeUsd) continue;
      rawTrades.push({ accountId: acct.id, assetClass: ac, deltaUsd: delta, inTaxableAccount: inTaxable });
    }
  }

  // Step 8.5 — Post-filter per-account balance correction.
  // minTradeUsd filtering can drop small trades on one side of the ledger without
  // dropping the matching trade on the other, re-introducing a net imbalance. Re-align
  // each account's net to its real newCash. See correctAccountNets (#126) for the algorithm.
  const trades = [...rawTrades];
  correctAccountNets(trades, nonLockedAccounts, acct => acct.newCash ?? 0, strategy.minTradeUsd);

  // Step 8.6 — Trade-count minimization (backlog #16).
  //
  // After balance correction, greedily drop the smallest remaining trades whose
  // removal keeps all projected weights within the *target* band (issue #42).  When
  // a trade is dropped, the per-account net invariant is restored by shrinking the
  // largest opposite-sign trade in the same account by the same amount (the "comp"
  // trade).  Both the dropped class and the comp class are checked against the
  // target band before committing.  The loop repeats until no more trades can be
  // dropped (convergence is guaranteed because the trade list strictly shrinks each
  // successful iteration).
  //
  // The acceptance band here is targetTolerance, NOT effectiveTolerance: the trigger
  // band decides whether to rebalance a class at all (step 2); once we do, we want to
  // land near ideal rather than at the trigger edge, so consolidation may only drop a
  // trade if the class still sits within the tighter target band (half the trigger by
  // default). This leaves drift headroom before the next rebalance re-triggers (#42).
  //
  // Only runs when toleranceAbs > 0 — with zero tolerance every trade is needed
  // to hit the exact target weights. (Effective per-class tolerance can still be 0
  // when toleranceRel × target evaluates to 0, but that's handled per-class below.)
  if (strategy.toleranceAbs > 0 && trades.length > 0) {
    // Build projected-value map: currentValue + sum of all kept trade deltas.
    const projVal: Record<AssetClass, number> = {} as Record<AssetClass, number>;
    for (const ac of ALL_ASSET_CLASSES) projVal[ac] = currentValue[ac];
    for (const t of trades) projVal[t.assetClass] += t.deltaUsd;

    let changed = true;
    while (changed) {
      changed = false;
      // Process smallest trades first — most likely to be droppable.
      trades.sort((a, b) => Math.abs(a.deltaUsd) - Math.abs(b.deltaUsd));

      for (let i = 0; i < trades.length; i++) {
        const t = trades[i];

        // Would dropping t push t's class outside the target band (issue #42)?
        const newProjAC = projVal[t.assetClass] - t.deltaUsd;
        if (
          Math.abs(newProjAC / householdValue - strategy.targets[t.assetClass]) >
          targetTolerance(t.assetClass, strategy)
        ) continue;

        // Find the largest opposite-sign trade in the same account to absorb the
        // balance gap left by removing t.
        const compCandidates = trades
          .filter((c, j) => j !== i && c.accountId === t.accountId &&
            Math.sign(c.deltaUsd) === -Math.sign(t.deltaUsd))
          .sort((a, b) => Math.abs(b.deltaUsd) - Math.abs(a.deltaUsd));

        if (compCandidates.length === 0) continue; // Nothing to compensate with.

        const comp = compCandidates[0];
        // comp.deltaUsd + t.deltaUsd: shrinks comp toward zero (opposite signs).
        const compNewDelta = comp.deltaUsd + t.deltaUsd;

        // Skip if the adjusted comp would fall in the minTradeUsd dead zone.
        if (
          Math.abs(compNewDelta) > EPSILON &&
          Math.abs(compNewDelta) < strategy.minTradeUsd
        ) continue;

        // Would adjusting comp push its class outside the target band (issue #42)?
        // Adjusting comp by t.deltaUsd shifts projected[comp.assetClass] by t.deltaUsd.
        const newProjComp = projVal[comp.assetClass] + t.deltaUsd;
        if (
          Math.abs(newProjComp / householdValue - strategy.targets[comp.assetClass]) >
          targetTolerance(comp.assetClass, strategy)
        ) continue;

        // Commit the drop.
        projVal[t.assetClass]    -= t.deltaUsd;
        projVal[comp.assetClass] += t.deltaUsd;
        trades.splice(i, 1); // remove t
        const compIdx = trades.indexOf(comp);
        if (Math.abs(compNewDelta) <= EPSILON) {
          trades.splice(compIdx, 1); // comp also cancels out entirely
        } else {
          trades[compIdx] = { ...comp, deltaUsd: compNewDelta };
        }
        changed = true;
        break; // Restart with the updated list and projVal.
      }
    }
  }

  // Step 8.7 — Composite-sell synthesis for blended funds (issue #40).
  //
  // The engine emits per-(account, sub-class) deltas. A blended fund (TDF, balanced
  // fund) is a single position whose composition is fixed — selling N% of it sells
  // N% of every sub-class proportionally. Sub-class trades that route to a blended
  // fund must therefore reflect that constraint, or the user can't execute them.
  //
  // Runs on every rebalance. The 5/25 tolerance band gates "should we act at all?"
  // and the non-blended-first attribution below gates "do we need to touch the
  // fund?" — so the fund only gets liquidated when the household drift exceeds
  // tolerance AND non-blended positions can't absorb the required sell. This
  // covers the realistic scenario where a user holds a large blended position
  // that no longer fits their target strategy and the only way to fix the
  // allocation is to sell it.
  //
  // For each non-locked account A with non-locked blended funds in it:
  //   1. Attribute existing sell demand per sub-class to non-blended positions first
  //      (the engine prefers selling them — they have no composition lock).
  //   2. For each blended fund B, compute the rate r at which B must be sold to
  //      satisfy the binding sub-class (the one whose residual / w_B[ac] is largest).
  //   3. Emit per-sub-class sells tagged with forceTicker = B.ticker for B's share.
  //      The resolver merges these into a single "sell N% of B" ResolvedTrade.
  //   4. Where r forces selling more of a sub-class than the engine wanted (over-sell),
  //      emit a compensating buy tagged with excludeTickers = [B.ticker] so the
  //      buy-back routes to another ticker in A. Net per-account delta is preserved.
  //   5. If A's effectiveAllowed excludes the over-sold class, no in-place buy-back
  //      is possible — emit BLENDED_FUND_OVERSELL and let the over-sell stand.
  flags.push(...synthesizeBlendedFundSells(
    accounts, positions, decompositions, trades,
    unlockedCurrent, effectiveAllowed, strategy,
  ));

  // Step 8.8 — Composite-buy substitution for blended funds (issue #49).
  //
  // The buy-side mirror of Step 8.7, resolving the sell/buy asymmetry PR #47
  // disclosed: when an account's per-class buys point in the same direction as
  // the composition of a blended fund the account already holds, one purchase
  // of the fund replaces several individual buys. Substitutions are
  // spend-neutral (per-account nets untouched), gated by the Step 8.6 target
  // band on every perturbed class, and only accepted when they collapse at
  // least two buy legs — every composite strictly reduces trade count.
  //
  // Runs after 8.6 (minimization can't drop a lone composite leg) and after
  // 8.7 (funds force-sold this run are excluded as buy candidates, and 8.7's
  // compensating buy-backs keep their excludeTickers routing). Disable with
  // strategy.preferCompositeBuys = false.
  flags.push(...synthesizeCompositeBuys(
    accounts, positions, decompositions, trades,
    currentValue, householdValue, strategy,
  ));

  // ── Tax-adjustment trade conversion (issue #7) ────────────────────────────
  //
  // Engine ran in TA dollars when enabled. Convert each trade delta to nominal
  // (what the user will execute at the broker) using the per-(account, direction)
  // factor from taCtx. After conversion, per-account nominal sums can diverge
  // from the user's real newCash because high-gain taxable sells produce more
  // nominal cash than their TA-target value would suggest. Re-run the balance
  // correction in nominal terms to absorb the residual, mirroring Step 8.5.
  let taProjectedWeights: Record<AssetClass, number> | null = null;
  // TA-space trades, kept for the #297 drift self-check (targets are TA weights).
  let taTrades: Trade[] | null = null;
  if (taEnabled && taCtx) {
    taTrades = trades.map(t => ({ ...t }));
    // Capture TA projected weights BEFORE conversion (the engine's own currentValue
    // is in TA space; trades are still in TA at this point).
    const taProjVal: Record<AssetClass, number> = { ...currentValue };
    for (const t of trades) taProjVal[t.assetClass] += t.deltaUsd;
    taProjectedWeights = Object.fromEntries(
      ALL_ASSET_CLASSES.map(ac => [ac, householdValue > 0 ? taProjVal[ac] / householdValue : 0]),
    ) as Record<AssetClass, number>;

    // Convert TA→nominal in place.
    for (let i = 0; i < trades.length; i++) trades[i] = convertTradeToNominal(trades[i], taCtx);
    for (let i = 0; i < avoidableSells.length; i++) {
      const a = avoidableSells[i];
      const f = taCtx.slotTaf[a.accountId][a.assetClass];
      if (f > EPSILON) avoidableSells[i] = { ...a, amountUsd: a.amountUsd / f };
    }

    // Nominal balance correction (mirror of Step 8.5) — same algorithm, but the
    // expected net is the account's *original* newCash (pre-TA-scaling), since trades
    // are now back in nominal dollars. See correctAccountNets (#126).
    correctAccountNets(
      trades,
      nonLockedAccounts,
      acct => originalNewCash[acct.id] ?? 0,
      strategy.minTradeUsd,
    );
  }

  // Trade-derived advisory flags (#128): TAXABLE_SALE, 529 rebalance-limit,
  // WASH_SALE_RISK, and TAXABLE_REBALANCE_AVOIDABLE. Extracted into deriveAdvisoryFlags
  // so the early returns share the exact same derivation (see advisoryFlags.ts) — the
  // structural guard that prevents a future flag from being skipped on a result path,
  // which is how bug #114 happened. Wash-sale gain detection reads originalPositions
  // (nominal basis); the trade list here is the final corrected/nominal one.
  flags.push(...deriveAdvisoryFlags({
    trades, accounts, originalPositions, classify, decompositions, avoidableSells,
  }));

  // Step 10 — Projected weights after trades.
  //
  // In TA mode the engine's currentValue / householdValue are already in TA
  // dollars and taProjectedWeights was captured BEFORE trade conversion. The
  // result's nominal projectedWeights are computed from the nominal snapshot
  // (taken upstream from original positions) plus the converted nominal trades.
  let nominalProjectedWeights: Record<AssetClass, number>;
  let taCurrentWeights: Record<AssetClass, number> | null = null;
  if (taEnabled && nominalCurrentValue && nominalHouseholdValue !== null) {
    const projVal = { ...nominalCurrentValue };
    for (const t of trades) projVal[t.assetClass] += t.deltaUsd;
    nominalProjectedWeights = nominalHouseholdValue > 0
      ? Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, projVal[ac] / nominalHouseholdValue])) as Record<AssetClass, number>
      : zeroByClass();
    taCurrentWeights = currentWeights; // engine ran in TA → these are TA weights
  } else {
    const projVal = { ...currentValue };
    for (const t of trades) projVal[t.assetClass] += t.deltaUsd;
    nominalProjectedWeights = Object.fromEntries(
      ALL_ASSET_CLASSES.map(ac => [ac, projVal[ac] / householdValue]),
    ) as Record<AssetClass, number>;
  }

  // Step 11 — Post-trade accuracy validation (5/25 rule, per-class).
  //
  // For every class that was out-of-tolerance before trades, check that the
  // projected weight now falls within the effective per-class tolerance of the
  // *reachable* target. If it doesn't, a hard constraint prevented the engine
  // from reaching it:
  //   • NO_ELIGIBLE_ACCOUNT — no account can hold this class
  //   • Locked positions exceed the class target — cannot reduce below the lock
  //   • minTradeUsd suppressed the needed trade — threshold is too large
  //
  // The reachable target is the scaled resting point that Step 5 actually sizes
  // toward — NOT the nominal target. When within-tolerance classes are frozen
  // (Principle 5), the engine distributes the remaining free capacity across
  // out-of-tolerance classes in proportion to their targets (Step 5), so a
  // fully-placeable class settles at target × scale, not the nominal target.
  // Comparing against the nominal target would spuriously flag a class whose only
  // "drift" is this expected freeze artifact — e.g. the sole OOT class can't be
  // rebalanced because the offsetting classes it would trade against are all within
  // tolerance and untouchable. That is not a hard constraint, so it must not raise
  // the "target not reachable" banner (issue #57).
  //
  // #117 refines that baseline for classes carrying immovable (locked) value: when a
  // class is locked *below* its target, the stranded lock plus the frozen-class scale
  // shortfall lands it at immovable + (target − immovable) × scale, which differs from
  // the plain target × scale by immovable × (1 − scale). Using target × scale there
  // spuriously raised or masked the flag in portfolios that mix locked positions with
  // frozen classes. A class locked *above* target keeps the target × scale baseline so
  // its un-reducible overage still flags. See the per-regime derivation at the
  // reachableValue computation below.
  //
  // A deviation only flags when it is BOTH out of band AND large enough to act on:
  //   1. |projected − reachableTarget| exceeds the per-class 5/25 effective band, and
  //   2. correcting it would take a trade of at least `minTradeUsd`.
  // The second gate reuses the user's own "ignore trades below" threshold to ignore
  // small absolute deviations. A class targeted at 0% makes the relative band collapse
  // to 0.25 × 0 = 0, so any residual the engine can't trade away — a sub-minTradeUsd
  // sweep, float noise, a tiny locked sliver — would otherwise flag even though the
  // engine correctly drove the class toward zero (issue #57). Since the user has opted
  // out of trades that small, a residual below the threshold is expected, not a hard
  // constraint, so it raises no banner. Deviations at or above the threshold that the
  // engine still couldn't close (no eligible account, a locked position above target,
  // or a minTradeUsd set large enough to block a genuinely material trade) do flag.
  //
  // Emits PROJECTED_OFF_TARGET so the UI can surface genuine constraints visibly
  // rather than leaving the user to notice the "After trades" column is still off.
  // In TA mode the check operates on TA projected weights vs targets (targets
  // are interpreted as TA weights when tax adjustment is enabled); `scale` and
  // `householdValue` are in the same space, so target × scale and the dollar
  // conversion stay consistent with the trades' minTradeUsd filter.
  //
  // This diagnostic uses effectiveTolerance (the trigger band), not the tighter
  // target band from step 8.6 (issue #42): it flags only genuine hard constraints
  // that left a class outside the band the user cares about acting on. The target
  // band is an internal "aim closer" goal, not a banner-worthy failure threshold.
  const checkProjected = (taEnabled && taProjectedWeights) ? taProjectedWeights : nominalProjectedWeights;
  // #301: an in-band class is normally untouched, so it can't have moved — unless
  // Step 8.7 over-sold it through a blended fund with no buy-back. Check those
  // against their nominal target too.
  const overSoldInBand = new Set(
    flags.filter(f => f.kind === 'BLENDED_FUND_OVERSELL')
      .map(f => (f as Extract<Flag, { kind: 'BLENDED_FUND_OVERSELL' }>).assetClass)
      .filter(ac => withinTolerance.has(ac)),
  );
  for (const ac of overSoldInBand) {
    const deviation = Math.abs(checkProjected[ac] - strategy.targets[ac]);
    if (deviation > effectiveTolerance(ac, strategy) && deviation * householdValue >= strategy.minTradeUsd) {
      flags.push({
        kind: 'PROJECTED_OFF_TARGET', assetClass: ac,
        projectedWeight: checkProjected[ac], targetWeight: strategy.targets[ac],
      });
    }
  }
  for (const ac of ALL_ASSET_CLASSES) {
    if (withinTolerance.has(ac)) continue;
    // #117: reachable dollar resting point. Two regimes, split on whether the
    // immovable (locked) value in this class sits below or above its target:
    //
    //   • Underweight lock (immovable ≤ target): the locked value is stranded BELOW
    //     target and the engine can only top up the movable remainder. Step 5 sizes
    //     that remainder as (target − immovable) × scale, so the class rests at
    //     immovable + (target − immovable) × scale. This is the #117 correction: the
    //     pre-#117 baseline of target × scale ignored the immovable, differing from
    //     the true resting point by immovable × (1 − scale) and spuriously flagging a
    //     class whose only "drift" is a low lock plus the frozen-class scale shortfall.
    //
    //   • Overweight lock (immovable > target): the locked value already EXCEEDS
    //     target and cannot be reduced. Here the reachable target stays the scaled
    //     nominal target (target × scale) — we deliberately give NO credit for the
    //     stuck overage, so the "can't reduce below the lock" miss still flags (this
    //     is the documented locked-above-target constraint, and preserves issue #57's
    //     locked-cash-above-a-0%-target flag, which a naive immovable credit — up to
    //     the full lock when scale = 0 — would have silenced).
    //
    // Divide by householdValue to a weight — both are in the same (possibly TA-scaled)
    // space as checkProjected.
    const reachableValue = immovableByClass[ac] <= targetValue[ac]
      ? immovableByClass[ac] + (targetValue[ac] - immovableByClass[ac]) * classScale[ac]
      : targetValue[ac] * classScale[ac];
    const reachableTarget = householdValue > 0 ? reachableValue / householdValue : 0;
    const deviation = Math.abs(checkProjected[ac] - reachableTarget);
    const outOfBand = deviation > effectiveTolerance(ac, strategy);
    const actionable = deviation * householdValue >= strategy.minTradeUsd;
    if (outOfBand && actionable) {
      flags.push({
        kind: 'PROJECTED_OFF_TARGET',
        assetClass: ac,
        projectedWeight: checkProjected[ac],
        targetWeight: strategy.targets[ac],
      });
    }
  }

  // Step 12 — End-of-run self-checks (#297). A safety net over the final plan:
  // every unlocked account nets to its cash flow (Principle 3; nominal in TA mode,
  // where the user's real newCash is what must balance), and the plan leaves the
  // household no further from target than it is now (in the engine's own space —
  // TA weights when tax adjustment is on). A failure becomes a blocking
  // ENGINE_CHECK_FAILED flag, never an exception.
  flags.push(...checkAccountNets(
    trades,
    nonLockedAccounts.map(a => ({
      accountId: a.id,
      expectedNetUsd: taEnabled ? (originalNewCash[a.id] ?? 0) : (a.newCash ?? 0),
    })),
  ));
  flags.push(...checkDriftNotWorse(
    currentValue, taTrades ?? trades, householdValue, strategy.targets, strategy.minTradeUsd,
  ));

  // Compose nominal currentWeights and currentValueByAccount for the result API.
  let nominalCurrentWeights = currentWeights;
  let resultCurrentValueByAccount = currentValueByAccount;
  let resultHouseholdValue = householdValue;
  if (taEnabled && nominalCurrentValue && nominalHouseholdValue !== null) {
    nominalCurrentWeights = nominalHouseholdValue > 0
      ? Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, nominalCurrentValue[ac] / nominalHouseholdValue])) as Record<AssetClass, number>
      : zeroByClass();
    resultHouseholdValue = nominalHouseholdValue;
    // Re-roll currentValueByAccount from original (unscaled) positions so the
    // per-account/per-class slot values displayed in the UI are nominal.
    const nomRoll = rollup(originalAccounts, originalPositions, classify, decompositions);
    resultCurrentValueByAccount = nomRoll.currentValueByAccount;
  }

  // Holdings-lens per-account maps for display (issue #78). Always built from the
  // nominal originals so the granularity matches what the user holds — independent
  // of the engine's allocation-lens redistribution. `trades` are nominal here, so
  // resolving them against the original positions yields the post-trade holdings.
  const nativeValueByAccount = nativeAllocationByAccount(originalAccounts, originalPositions, classify, decompositions);
  const resolvedForDisplay = resolveTradeVehicles(trades, originalPositions, decompositions, classify, strategy.targets);
  const projectedNativeValueByAccount = projectedNativeAllocationByAccount(
    nativeValueByAccount, resolvedForDisplay, classify, decompositions,
  );

  // Surface idle / free cash as CASH so the breakdowns reconcile (issues #83/#84/#87).
  nominalCurrentWeights = surfaceIdleCash(
    originalAccounts, idleCashByAccount, depositByAccount,
    nativeValueByAccount, projectedNativeValueByAccount,
    resultCurrentValueByAccount, resolvedForDisplay, nominalCurrentWeights, resultHouseholdValue,
  );

  return buildResult({
    strategy,
    householdValue: resultHouseholdValue,
    currentWeights: nominalCurrentWeights,
    targetWeights: strategy.targets,
    projectedWeights: nominalProjectedWeights,
    currentValueByAccount: resultCurrentValueByAccount,
    nativeValueByAccount,
    projectedNativeValueByAccount,
    withdrawalByAccount,
    depositByAccount,
    trades,
    flags,
    taxAdjusted: taEnabled && taCurrentWeights && taProjectedWeights ? {
      householdValue: householdValue, // engine's householdValue is in TA dollars
      currentWeights: taCurrentWeights,
      projectedWeights: taProjectedWeights,
    } : undefined,
  });
}
