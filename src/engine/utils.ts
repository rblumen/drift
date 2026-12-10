import type { AssetClass, FundDecomposition, Strategy, ClassValues } from './types.js';
import { ALL_ASSET_CLASSES } from './types.js';

// Dollar threshold below which a value difference is treated as floating-point noise.
export const EPSILON = 0.005;

export function zeroByClass(): ClassValues {
  return Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, 0])) as ClassValues;
}

/** Bogleheads / Swedroe 5/25 rule: a class is "out of tolerance" when its drift
 *  exceeds either band — the tighter wins. For small targets the relative band
 *  (toleranceRel × target) is tighter; for large targets the absolute band wins. */
export function effectiveTolerance(ac: AssetClass, strategy: Strategy): number {
  return Math.min(strategy.toleranceAbs, strategy.toleranceRel * strategy.targets[ac]);
}

/** Target band for rebalancing (issue #42): a tightened fraction of the trigger
 *  tolerance used by the trade-count-minimization pass as its acceptance band, so
 *  rebalanced classes land near ideal rather than at the trigger edge. The trigger
 *  band (effectiveTolerance) still governs *whether* to act; this governs *how
 *  close* to settle. By default (rebalanceTargetFraction 0.5) it is half the
 *  trigger band; a fraction of 1.0 collapses it back to the trigger band. */
export function targetTolerance(ac: AssetClass, strategy: Strategy): number {
  return strategy.rebalanceTargetFraction * effectiveTolerance(ac, strategy);
}

/** Clamp to [0, 1]. NaN passes through unchanged. */
export function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/** A blended fund's decomposition by ticker, or undefined for a plain fund.
 *  Decomposition maps are keyed by upper-case ticker; this does the case-folding. */
export function decompositionFor(
  decompositions: Record<string, FundDecomposition>,
  ticker: string,
): FundDecomposition | undefined {
  return decompositions[ticker.toUpperCase()];
}
