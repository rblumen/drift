import type { AssetClass, Strategy, Trade } from './types';
import { ALL_ASSET_CLASSES } from './types';
import { EPSILON, targetTolerance } from './utils';

/**
 * Step 8.6 — Trade-count minimization (backlog #16).
 *
 * After balance correction, greedily drop the smallest remaining trades whose
 * removal keeps all projected weights within the *target* band (issue #42).  When
 * a trade is dropped, the per-account net invariant is restored by shrinking the
 * largest opposite-sign trade in the same account by the same amount (the "comp"
 * trade).  Both the dropped class and the comp class are checked against the
 * target band before committing.  The loop repeats until no more trades can be
 * dropped (convergence is guaranteed because the trade list strictly shrinks each
 * successful iteration).
 *
 * The acceptance band here is targetTolerance, NOT effectiveTolerance: the trigger
 * band decides whether to rebalance a class at all (step 2); once we do, we want to
 * land near ideal rather than at the trigger edge, so consolidation may only drop a
 * trade if the class still sits within the tighter target band (half the trigger by
 * default). This leaves drift headroom before the next rebalance re-triggers (#42).
 *
 * Only runs when toleranceAbs > 0 — with zero tolerance every trade is needed
 * to hit the exact target weights. (Effective per-class tolerance can still be 0
 * when toleranceRel × target evaluates to 0, but that's handled per-class below.)
 *
 * Mutates `trades` in place (sorted smallest-first as a side effect).
 */
export function minimizeTrades(
  trades: Trade[],
  currentValue: Record<AssetClass, number>,
  householdValue: number,
  strategy: Strategy,
): void {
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
}
