import type { AssetClass, ClassDrift, DriftSummary, Strategy } from './types';
import { ALL_ASSET_CLASSES } from './types';
import { effectiveTolerance } from './utils';

/**
 * Summarize household drift from target (#326). Computed once by the engine (it is
 * part of every RebalanceResult) so every screen that reports "drift from target" —
 * Overview and Results — reads the same numbers.
 *
 * Weights are taken at the engine's own granularity — after parent consolidation —
 * so a parent-level sleeve (FIXED_INCOME, DEVELOPED_INTL, ALTERNATIVES under the
 * default targets) is a class like any other; each dollar sits in exactly one class.
 * The caller passes the weights in the space the targets are expressed in (after-tax
 * weights when tax adjustment is on), with `householdValue` in that same space.
 *
 * A class is out of band when it is outside its 5/25 effective band (Goal 5) and the
 * deviation is worth at least `minTradeUsd` — the same "out of band AND actionable"
 * test the engine uses for its projected-off-target check, so a few dollars of float
 * or cash dust in a 0%-target class (relative band 0) is not reported. The test is the
 * same in drawdown mode, where the engine trades every class: the summary describes
 * the portfolio, not which classes the engine chose to freeze.
 */
export function summarizeDrift(input: {
  currentWeights: Record<AssetClass, number>;
  projectedWeights: Record<AssetClass, number>;
  strategy: Strategy;
  householdValue: number;
}): DriftSummary {
  const { currentWeights, projectedWeights, strategy, householdValue } = input;
  const classes: ClassDrift[] = [];
  for (const ac of ALL_ASSET_CLASSES) {
    const current = currentWeights[ac] ?? 0;
    const target = strategy.targets[ac] ?? 0;
    const projected = projectedWeights[ac] ?? 0;
    if (current === 0 && target === 0 && projected === 0) continue;
    const drift = current - target;
    const outOfBand = Math.abs(drift) > effectiveTolerance(ac, strategy)
      && Math.abs(drift) * householdValue >= strategy.minTradeUsd;
    classes.push({ assetClass: ac, current, target, projected, drift, projectedDrift: projected - target, outOfBand });
  }
  return {
    classes,
    maxDrift: classes.reduce((m, c) => Math.max(m, Math.abs(c.drift)), 0),
    maxProjectedDrift: classes.reduce((m, c) => Math.max(m, Math.abs(c.projectedDrift)), 0),
    outOfBandCount: classes.filter(c => c.outOfBand).length,
  };
}
