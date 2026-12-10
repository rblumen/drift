import type { AssetClass, Strategy, Position, FundDecomposition, ClassValues, ValuesByAccount } from './types.js';
import type { ClassifyFn } from './classify.js';

export interface ClassGroup {
  readonly children: readonly AssetClass[];
  // Default split weights. Two uses:
  //   1. Rollup redistribution of parent-class *holdings* into child-class
  //      currentValue buckets (always applied — see rollup.ts).
  //   2. Migration of a parent-level *target* into child targets, but ONLY when
  //      `migrateSplit` is true (see below).
  // Must sum to 1.0.
  readonly defaultWeights: Readonly<Record<string, number>>;
  // When true, a parent-level target is auto-split into child targets on load
  // (schema migration). Reserve this for *synthetic* parents that are never held
  // at the parent level — US_TOTAL_MARKET is always expressed as its cap children,
  // so an old save with US_TOTAL_MARKET: 0.575 must split.
  //
  // When false/omitted (the default), a parent target is preserved as-is on load.
  // The class is held at the parent level; its children surface only via the
  // visibility rule (held or individually targeted) and the user opts into the
  // split explicitly in the Strategy panel. This keeps simple portfolios from
  // being force-subdivided on upgrade (e.g. a 20% FIXED_INCOME sleeve should not
  // silently fan out into five bond sub-classes the user never asked for).
  //
  // Note: rollup redistribution and `consolidateParentClasses` still operate
  // generically regardless of this flag — a parent-level holding (e.g. BND) is
  // redistributed to children for leaf-granular reasoning, then folded back to the
  // parent at drift time when the target sits at the parent level. The flag governs
  // *targets* only.
  readonly migrateSplit?: boolean;
}

/**
 * Declarative parent → children hierarchy.
 *
 * Adding a new relationship here is the only change needed to make rollup, resolve,
 * and schema migration all treat the new parent class generically. See:
 *   - rollup.ts  — four-map propagation of parent holdings to children
 *   - resolve.ts — coveredClasses() expansion; greenfield buy promotion
 *   - schema.ts  — migrateStrategyTargets() target split on load
 */
/** The parent classes — exactly the keys of CLASS_HIERARCHY. */
export type ParentClass = 'US_TOTAL_MARKET' | 'DEVELOPED_INTL' | 'FIXED_INCOME' | 'ALTERNATIVES';

export const CLASS_HIERARCHY: Record<ParentClass, ClassGroup> = {
  US_TOTAL_MARKET: {
    children: ['US_LARGE_CAP', 'US_MID_CAP', 'US_SMALL_CAP'],
    // Russell index cap weights: Russell 1000 (LC), Russell Midcap (MC), Russell 2000 (SC).
    defaultWeights: { US_LARGE_CAP: 0.67, US_MID_CAP: 0.25, US_SMALL_CAP: 0.08 },
    // Synthetic parent — a portfolio holds total-market funds, but the *target* is
    // always the cap split, so split parent targets on migration.
    migrateSplit: true,
  },
  // Developed-ex-US, sliced by region (MSCI EAFE ≈ Europe 62 / Pacific 38). Held at
  // the parent level by default (most holders own one broad fund like VXUS/VEA).
  DEVELOPED_INTL: {
    children: ['DEVELOPED_EUROPE', 'DEVELOPED_PACIFIC'],
    defaultWeights: { DEVELOPED_EUROPE: 0.62, DEVELOPED_PACIFIC: 0.38 },
  },
  // Fixed income, sliced by sector. Anchored on the Bloomberg US Aggregate
  // (Treasury ≈ ⅓, with MBS folded into US_TREASURY for v1), plus a muni sleeve
  // (the taxable-account vehicle) and TIPS/INTL the Agg omits. Held at the parent
  // level by default; sub-classing exists so munis place in taxable and the rest
  // shelter in tax-advantaged.
  FIXED_INCOME: {
    children: ['US_TREASURY', 'US_CORP_BOND', 'MUNI_BOND', 'TIPS', 'INTL_BOND'],
    defaultWeights: {
      US_TREASURY: 0.35, US_CORP_BOND: 0.25, MUNI_BOND: 0.20, TIPS: 0.10, INTL_BOND: 0.10,
    },
  },
  ALTERNATIVES: {
    children: ['CRYPTO', 'PRECIOUS_METALS'],
    defaultWeights: { CRYPTO: 0.50, PRECIOUS_METALS: 0.50 },
  },
};

// Reverse map: child → parent. Derived from CLASS_HIERARCHY — do not edit by hand.
export const PARENT_CLASS: Partial<Record<AssetClass, AssetClass>> = Object.fromEntries(
  Object.entries(CLASS_HIERARCHY).flatMap(([parent, group]) =>
    group.children.map(child => [child, parent as AssetClass]),
  ),
) as Partial<Record<AssetClass, AssetClass>>;

/** True when `ac` is a parent class with declared children (e.g. ALTERNATIVES, US_TOTAL_MARKET). */
export function isParentClass(ac: AssetClass): boolean {
  return ac in CLASS_HIERARCHY;
}

/** The hierarchy entry for `ac`, or undefined when `ac` is not a parent class. */
export function classGroup(ac: AssetClass): ClassGroup | undefined {
  return (CLASS_HIERARCHY as Partial<Record<AssetClass, ClassGroup>>)[ac];
}

/**
 * Synthesize implicit single-sleeve blended-fund decompositions for held broad
 * funds (issue #215).
 *
 * A held fund whose ticker classifies to a PARENT class (US_TOTAL_MARKET,
 * FIXED_INCOME, DEVELOPED_INTL, ALTERNATIVES) is really a *blend* of that parent's
 * cap / sector / region sleeves: trading $X of it moves every sleeve in the fund's
 * fixed proportion, never $X of a single sleeve. Expressing the holding as the
 * parent-level decomposition `{ P: 1.0 }` routes it through the existing
 * blended-fund machinery (rollup's `blendedValueByAccount`, Steps 8.7 / 8.8, and
 * resolve's multi-sleeve merge), so a lone sleeve trade can no longer be pinned to
 * the fund with a misleading single-sleeve label and an unexecutable dollar amount.
 *
 * The slice is expressed at the PARENT level on purpose — exactly how a target-date
 * fund's sleeves are carried (see `src/data/targetDateFunds.ts`). `rollup`'s
 * hierarchy redistribution and `effectiveDecomposition` turn it into leaf weights
 * wherever the strategy targets children.
 *
 * Rules:
 *   • Only synthesized when ABSENT — an explicit user- or target-date-supplied
 *     decomposition always wins.
 *   • Only for PARENT classifications — funds that classify to a leaf class
 *     (e.g. FXAIX → US_LARGE_CAP) get nothing; trading them is already exact.
 *   • Locked positions are skipped — their value stays on the hard-immovability
 *     path (a fully-locked broad holding is never traded, so it needs no
 *     decomposition; a ticker also held unlocked elsewhere is covered by that
 *     unlocked instance).
 *
 * Returns the SAME map reference when nothing was synthesized, so simple
 * portfolios keep byte-identical behavior (no new object identity to invalidate
 * memoization, no blended-fund code paths newly engaged).
 */
export function synthesizeImplicitDecompositions(
  positions: Position[],
  decompositions: Record<string, FundDecomposition>,
  classify: ClassifyFn,
): Record<string, FundDecomposition> {
  let augmented: Record<string, FundDecomposition> | null = null;
  for (const pos of positions) {
    if (pos.locked) continue;
    const key = pos.ticker.toUpperCase();
    if (decompositions[key] || augmented?.[key]) continue;
    const ac = classify(pos.ticker);
    if (ac === null || !isParentClass(ac)) continue;
    augmented ??= { ...decompositions };
    augmented[key] = { [ac]: 1 };
  }
  return augmented ?? decompositions;
}

/** How far a blend's weights may be from 100% and still count as rounding: half a
 *  percentage point, the same allowance the blend editor gives. */
export const BLEND_SUM_TOLERANCE = 0.005;

/** Sum of a blend's usable (finite, positive) weights. */
export function blendWeightSum(decomp: FundDecomposition): number {
  return (Object.values(decomp) as number[]).reduce((s, w) => s + (Number.isFinite(w) && w > 0 ? w : 0), 0);
}

/**
 * True when a blend's weights are off 100% by more than rounding. That is not
 * something to repair quietly: the gap may be a class left out of the blend, and
 * scaling the rest up would spread its share over the wrong classes (#321).
 */
export function blendWeightsOff(decomp: FundDecomposition): boolean {
  const sum = blendWeightSum(decomp);
  // The small allowance keeps a sum of exactly 99.5% or 100.5% on the rounding side
  // despite floating-point error.
  return sum > 0 && Math.abs(sum - 1) > BLEND_SUM_TOLERANCE + 1e-9;
}

/**
 * Normalize every blended-fund decomposition so its weights sum to exactly 1
 * (#321). rollup adds the fund's full market value to the account but only
 * Σ(weight × value) to the classes, so weights summing to 0.995 understated every
 * class weight and left the household short of 1. Non-finite and non-positive
 * weights are dropped first; a decomposition with nothing left is dropped, so the
 * ticker falls back to its classification.
 *
 * Returns the SAME map reference when every decomposition already sums to 1, so
 * well-formed inputs keep their identity.
 *
 * The engine normalizes everything, so its arithmetic is always sound, and raises
 * BLEND_WEIGHTS_OFF for a held blend that was off by more than rounding. With
 * `roundingOnly` (saved state), such a blend is left untouched instead.
 */
export function normalizeDecompositions(
  decompositions: Record<string, FundDecomposition>,
  roundingOnly = false,
): Record<string, FundDecomposition> {
  let out: Record<string, FundDecomposition> | null = null;
  for (const [ticker, decomp] of Object.entries(decompositions)) {
    const entries = Object.entries(decomp) as [AssetClass, number][];
    const kept = entries.filter(([, w]) => Number.isFinite(w) && w > 0);
    const sum = kept.reduce((s, [, w]) => s + w, 0);
    if (kept.length === entries.length && Math.abs(sum - 1) < 1e-9) continue;
    // Saved state keeps a blend that is off by more than rounding exactly as it
    // was stored, so the person can be shown it and choose the fix (#321).
    if (roundingOnly && blendWeightsOff(decomp)) continue;
    out ??= { ...decompositions };
    if (sum <= 0) {
      delete out[ticker];
      continue;
    }
    out[ticker] = Object.fromEntries(kept.map(([ac, w]) => [ac, w / sum])) as FundDecomposition;
  }
  return out ?? decompositions;
}

/**
 * Resolve targets set on BOTH a parent and one or more of its children (#320).
 *
 * The engine targets each family at one level: the parent (all children 0, and
 * consolidateParentClasses folds child holdings into it) or the children (parent
 * 0, and rollup splits parent-level holdings into them by defaultWeights). With
 * both set, neither applies: consolidation is skipped, a parent-level holding is
 * still split by default weights, and the same trades come back after they are
 * executed. The Strategy panel never produces this state, but imports and saved
 * state can carry it.
 *
 * Resolved at the child level: the parent's target is split into its children
 * by defaultWeights (the split the Strategy panel's expand action starts from)
 * and added to whatever they already carry, so the family's total is unchanged.
 * A parent-level holding then rolls up by the same weights, so it matches. Numeric values only;
 * returns the same object when nothing needs resolving.
 */
export function splitMixedParentTargets<T extends Record<string, unknown>>(targets: T): T {
  let out: Record<string, unknown> | null = null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  for (const [parent, group] of Object.entries(CLASS_HIERARCHY)) {
    const t = out ?? targets;
    const parentVal = num(t[parent]);
    if (parentVal <= 0) continue;
    const { children, defaultWeights } = group;
    if (!children.some(c => num(t[c]) > 0)) continue;
    out ??= { ...targets };
    let allocated = 0;
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      // Last child absorbs floating-point remainder so the family total is exact.
      const share = i === children.length - 1
        ? parentVal - allocated
        : parentVal * (defaultWeights[c] ?? 0);
      allocated += share;
      out[c] = num(out[c]) + share;
    }
    out[parent] = 0;
  }
  return (out ?? targets) as T;
}

/** True when `ac` is a sub-class nested under a parent (e.g. CRYPTO, US_LARGE_CAP). */
export function isChildClass(ac: AssetClass): boolean {
  return ac in PARENT_CLASS;
}

/** The children of `ac`, or an empty array when `ac` is not a parent class. */
export function childrenOf(ac: AssetClass): readonly AssetClass[] {
  return classGroup(ac)?.children ?? [];
}

/**
 * Consolidation pass — the inverse of the rollup redistribution.
 *
 * After rollup, parent-class holdings have been split into child-class buckets.
 * When the user's strategy targets the PARENT level (parent target > 0, all child
 * targets = 0), child-class values should count toward the parent for the purposes
 * of drift detection and trade sizing. Without this step, a user holding GLD
 * (PRECIOUS_METALS) with target ALTERNATIVES: 2.5% would show PRECIOUS_METALS
 * overshoot + ALTERNATIVES shortfall and generate spurious trades.
 *
 * Consolidation is skipped for US_TOTAL_MARKET (its target is always 0 and its
 * children are always the intended target level) and any parent whose children
 * already carry non-zero individual targets.
 *
 * Must be called on all four tracking maps together to preserve the invariant
 * that every map reflects the same logical state.
 */
export function consolidateParentClasses(
  targets: Strategy['targets'],
  currentValue: ClassValues,
  currentValueByAccount: ValuesByAccount,
  lockedValueByAccount: ValuesByAccount,
  blendedValueByAccount: ValuesByAccount,
): void {
  for (const [parent, group] of Object.entries(CLASS_HIERARCHY)) {
    const parentAc = parent as AssetClass;
    const { children } = group;

    // Only consolidate when the user is targeting at the parent level.
    if ((targets[parentAc] ?? 0) === 0) continue;
    if (children.some(c => (targets[c] ?? 0) > 0)) continue;

    // Sum child values into the parent across all four maps.
    for (const child of children) {
      currentValue[parentAc] += currentValue[child];
      currentValue[child] = 0;
    }

    for (const acctId of Object.keys(currentValueByAccount)) {
      for (const child of children) {
        currentValueByAccount[acctId][parentAc] += currentValueByAccount[acctId][child];
        currentValueByAccount[acctId][child] = 0;

        lockedValueByAccount[acctId][parentAc] += lockedValueByAccount[acctId][child];
        lockedValueByAccount[acctId][child] = 0;

        blendedValueByAccount[acctId][parentAc] += blendedValueByAccount[acctId][child];
        blendedValueByAccount[acctId][child] = 0;
      }
    }
  }
}
