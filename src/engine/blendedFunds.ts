// Blended-fund trade synthesis (issues #40, #49). A blended fund is one position
// with a fixed composition, so its per-class trades must move together: Step 8.7
// sells it proportionally, Step 8.8 buys it in place of several per-class buys.

import type { Account, Position, Strategy, AssetClass, Flag, FundDecomposition, Trade, ClassValues, ValuesByAccount } from './types.js';
import { ALL_ASSET_CLASSES } from './types.js';
import { childrenOf, classGroup, PARENT_CLASS } from './hierarchy.js';
import { isTaxableAccount } from './placementHierarchy.js';
import { EPSILON, decompositionFor, targetTolerance, zeroByClass } from './utils.js';
import { correctAccountNets } from './taxAdjust.js';

/**
 * Step 8.7 — Composite-sell synthesis for blended funds (issue #40).
 *
 * The engine emits per-(account, sub-class) deltas. A blended fund is a single
 * position whose composition is fixed — selling N% of it sells N% of every
 * sub-class proportionally — so sub-class trades that route to it must reflect
 * that, or the user can't execute them.
 *
 * The 5/25 tolerance band gates "should we act at all?" and the non-blended-first
 * attribution below gates "do we need to touch the fund?", so a fund is only sold
 * when household drift exceeds tolerance AND non-blended positions can't absorb
 * the required sell (e.g. a large blended position that no longer fits the
 * target strategy).
 *
 * For each non-locked account A with non-locked blended funds in it:
 *   1. Attribute existing sell demand per sub-class to non-blended positions first
 *      (they have no composition lock).
 *   2. For each blended fund B, compute the rate r at which B must be sold to
 *      satisfy the binding sub-class (the one whose residual / w_B[ac] is largest).
 *   3. Emit per-sub-class sells tagged with forceTicker = B.ticker for B's share.
 *      The resolver merges these into a single "sell N% of B" ResolvedTrade.
 *   4. Where r forces selling more of a sub-class than the engine wanted (over-sell),
 *      emit a compensating buy tagged with excludeTickers = [B.ticker] so the
 *      buy-back routes to another ticker in A. Net per-account delta is preserved.
 *   5. If A can't hold the over-sold class, emit BLENDED_FUND_OVERSELL instead.
 *
 * Implementation notes:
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
/**
 * The slots (account × class) that hold part of an unlocked blended fund, in the
 * engine's effective class vocabulary. A class-level remainder there is not a
 * holding's remainder (the fund's other sleeves decide how much of it sells), so
 * the sliver sweep leaves those slots to Step 8.7 (#416).
 */
export function blendedSlots(
  accounts: Account[],
  positions: Position[],
  decompositions: Record<string, FundDecomposition>,
  strategy: Strategy,
): Record<string, Set<AssetClass>> {
  const out: Record<string, Set<AssetClass>> = {};
  for (const A of accounts) out[A.id] = new Set();
  for (const p of positions) {
    if (p.locked || !out[p.accountId]) continue;
    const decomp = decompositionFor(decompositions, p.ticker);
    if (!decomp) continue;
    const eff = effectiveDecomposition(decomp, strategy.targets);
    const legs = (Object.keys(eff) as AssetClass[]).filter(ac => (eff[ac] ?? 0) > 0);
    if (legs.length < 2) continue;
    for (const ac of legs) out[p.accountId].add(ac);
  }
  return out;
}

export function synthesizeBlendedFundSells(
  accounts: Account[],
  positions: Position[],
  decompositions: Record<string, FundDecomposition>,
  trades: Trade[],
  unlockedCurrent: ValuesByAccount,
  effectiveAllowed: Record<string, Set<AssetClass>>,
  strategy: Strategy,
): Flag[] {
  const flags: Flag[] = [];

  for (const A of accounts) {
    if (A.locked) continue;

    const heldFunds = positions
      .filter(p => p.accountId === A.id && decompositionFor(decompositions, p.ticker) && !p.locked)
      .sort((a, b) => b.marketValue - a.marketValue);
    if (heldFunds.length === 0) continue;

    // Express each fund in the engine's EFFECTIVE class vocabulary — the same lens
    // rollup + consolidateParentClasses put holdings and sell demand through (issue
    // #215). A parent-level slice (an implicit total-market fund's US_TOTAL_MARKET,
    // a blended fund's US_TOTAL_MARKET sleeve) fans out to its cap children when
    // they are targeted individually; a child-level slice folds back to its parent
    // when the parent is targeted. Sell demand is keyed in that vocabulary, so the
    // fund must be too or its residual would read as 0. A fund whose effective
    // composition collapses to a SINGLE class has no composition to preserve — the
    // ordinary sell path already routes it to the fund — so it is not a
    // composite-sell candidate.
    const effByFund = new Map<string, Partial<Record<AssetClass, number>>>();
    const blendedFunds = heldFunds.filter(B => {
      const eff = effectiveDecomposition(decompositionFor(decompositions, B.ticker)!, strategy.targets);
      const legs = (Object.keys(eff) as AssetClass[]).filter(ac => (eff[ac] ?? 0) > 0);
      if (legs.length < 2) return false;
      effByFund.set(B.ticker.toUpperCase(), eff);
      return true;
    });
    if (blendedFunds.length === 0) continue;

    const inTaxable = isTaxableAccount(A);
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
      const residual: ClassValues = zeroByClass();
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

      // #416: a sale that would leave less than minTradeUsd of the fund sells it
      // out instead. The few extra dollars per sleeve are over-sells, handled below.
      const rest = (1 - r) * B.marketValue;
      if (r * B.marketValue >= strategy.minTradeUsd && rest > EPSILON && rest < strategy.minTradeUsd) r = 1;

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
        // re-route is needed — it routes to a non-blended ticker.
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
          // #416: a buy-back below minTradeUsd is a dust trade (Goal 10), so the
          // dollars join the account's largest ordinary buy instead.
          const largestBuy = overAmt < strategy.minTradeUsd
            ? trades.reduce((best, t, i) =>
                t.accountId === A.id && t.deltaUsd > 0 && !t.forceTicker && !t.excludeTickers
                  && (best < 0 || t.deltaUsd > trades[best].deltaUsd) ? i : best, -1)
            : -1;
          if (largestBuy >= 0) {
            trades[largestBuy] = { ...trades[largestBuy], deltaUsd: trades[largestBuy].deltaUsd + overAmt };
          } else if (effectiveAllowed[A.id]?.has(ac)) {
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
 *  • A parent-level slice (e.g. a blended fund's US_TOTAL_MARKET sleeve) is redistributed
 *    into its children by defaultWeights when targeting is at the child level
 *    (mirror of rollup's redistribution).
 *  • A child-level slice folds into its parent when the strategy targets the
 *    parent (mirror of consolidateParentClasses).
 *  • Everything else passes through unchanged.
 */
export function effectiveDecomposition(
  decomp: FundDecomposition,
  targets: Strategy['targets'],
): Partial<Record<AssetClass, number>> {
  const parentTargeted = (p: AssetClass) =>
    (targets[p] ?? 0) > 0 && childrenOf(p).every(c => (targets[c] ?? 0) === 0);

  const out: Partial<Record<AssetClass, number>> = {};
  const add = (ac: AssetClass, w: number) => { out[ac] = (out[ac] ?? 0) + w; };
  for (const [ac, w] of Object.entries(decomp) as [AssetClass, number][]) {
    if (!w || w <= 0) continue;
    const group = classGroup(ac);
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
 *    zero-demand slices like a blended fund's cash sleeve) and classes whose residual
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
export function synthesizeCompositeBuys(
  accounts: Account[],
  positions: Position[],
  decompositions: Record<string, FundDecomposition>,
  trades: Trade[],
  currentValue: ClassValues,
  householdValue: number,
  strategy: Strategy,
): Flag[] {
  const flags: Flag[] = [];
  if (!strategy.preferCompositeBuys || householdValue <= 0) return flags;

  interface Fit {
    ticker: string;
    s: number;                                     // composite spend (fund dollars)
    collapsed: number;                             // individual buy legs removed
    w: Partial<Record<AssetClass, number>>;        // normalized effective weights
    keptByClass: ClassValues;       // residual demand kept per class
    bByClass: ClassValues;          // eligible demand per class
  }

  for (const A of accounts) {
    if (A.locked) continue;
    const inTaxable = isTaxableAccount(A);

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
        if (!decompositionFor(decompositions, p.ticker) || soldHere.has(key) || seen.has(key)) return false;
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
        const raw = effectiveDecomposition(decompositionFor(decompositions, ticker)!, strategy.targets);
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
