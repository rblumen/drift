// The Strategy tab's target-allocation draft (#347): the percent strings the
// inputs edit, the per-parent split/composite handles, and the conversion back
// to fractional strategy targets. Pure — no React — so the parsing and
// rounding rules are unit-tested here rather than through the panel.
//
// Units: draft strings and composites are percent (0–100) with one decimal;
// strategy targets are fractions (0–1). Rounding to one decimal happens only
// when a value is written back into a draft string (display).

import type { AssetClass } from '../engine/types';
import { ALL_ASSET_CLASSES } from '../engine/types';
import { CLASS_HIERARCHY, PARENT_CLASS, classGroup, isParentClass, isChildClass, childrenOf } from '../engine/hierarchy';
import { parsePct } from './parseInput';

/** Parent classes (US_TOTAL_MARKET, ALTERNATIVES, …), keyed in CLASS_HIERARCHY. */
export const PARENT_CLASSES = Object.keys(CLASS_HIERARCHY) as AssetClass[];
const CHILD_CLASSES = new Set<AssetClass>(Object.keys(PARENT_CLASS) as AssetClass[]);
/** Rows of the target/placement tables; children render beneath their parent. */
export const TOP_LEVEL_CLASSES = ALL_ASSET_CLASSES.filter(ac => !CHILD_CLASSES.has(ac));

/** A proportion split over a parent's children (values sum to ~1). */
export type Split = Record<string, number>;

/** Normalised child proportions from current child weights (in percent). Falls back to the
 *  parent's declared default split (e.g. Russell cap weights) when all children are zero. */
export function deriveSplit(parent: AssetClass, vals: Record<string, number>): Split {
  const children = childrenOf(parent);
  const total = children.reduce((s, c) => s + (vals[c] || 0), 0);
  if (total < 0.001) return { ...classGroup(parent)!.defaultWeights };
  return Object.fromEntries(children.map(c => [c, (vals[c] || 0) / total]));
}

/** Distribute a composite total (percent) across a parent's children using a split.
 *  The last child absorbs any rounding remainder so the children always re-sum to the total. */
export function splitComposite(parent: AssetClass, totalPct: number, split: Split): Record<string, string> {
  const children = childrenOf(parent);
  const out: Record<string, string> = {};
  let acc = 0;
  children.forEach((c, i) => {
    if (i < children.length - 1) {
      const v = totalPct * (split[c] ?? 0);
      out[c] = v.toFixed(1);
      acc += v;
    } else {
      out[c] = Math.max(totalPct - acc, 0).toFixed(1);
    }
  });
  return out;
}

/** True when the split matches the parent's declared default weights (within rounding). */
export function isDefaultSplit(parent: AssetClass, split: Split): boolean {
  const def = classGroup(parent)!.defaultWeights;
  return childrenOf(parent).every(c => Math.abs((split[c] ?? 0) - (def[c] ?? 0)) < 0.005);
}

// Weights are clamped to 0..100 by parsePct, so a typed -20 or 120 can never
// reach the store (#307).
/** Build the strategy.targets map from local weight strings and expansion state.
 *  An expanded parent stores 0 (children carry); a collapsed parent carries its own
 *  weight (children store 0); standalone classes store their weight directly. */
export function buildTargets(w: Record<AssetClass, string>, exp: Record<string, boolean>): Record<AssetClass, number> {
  return Object.fromEntries(ALL_ASSET_CLASSES.map(ac => {
    let v: number;
    if (isParentClass(ac)) {
      v = exp[ac] ? 0 : (parsePct(w[ac], 0)) / 100;
    } else if (isChildClass(ac)) {
      const parent = PARENT_CLASS[ac]!;
      v = exp[parent] ? (parsePct(w[ac], 0)) / 100 : 0;
    } else {
      v = (parsePct(w[ac], 0)) / 100;
    }
    return [ac, v];
  })) as Record<AssetClass, number>;
}

/** Rescale fractional targets so they sum to exactly 1; returned as-is when already there. */
export function normalizeTargets(t: Record<AssetClass, number>, total: number): Record<AssetClass, number> {
  if (total <= 0 || Math.abs(total - 1) < 1e-12) return t;
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v / total])) as Record<AssetClass, number>;
}

/**
 * Proportionally rescale a set of percent weights so the given leaf keys sum to
 * exactly 100 (#194 "Normalize to 100%"). Returns a new map with each leaf's
 * value scaled by 100/total and formatted to one decimal; non-leaf keys are
 * passed through untouched. A total of 0 (nothing to scale) returns the input
 * unchanged.
 */
export function normalizeToHundredWeights(
  weights: Record<string, string>,
  leaves: string[],
): Record<string, string> {
  const total = leaves.reduce((s, ac) => s + (parsePct(weights[ac], 0)), 0);
  if (total <= 0) return { ...weights };
  const factor = 100 / total;
  const out = { ...weights };
  for (const ac of leaves) out[ac] = ((parsePct(weights[ac], 0)) * factor).toFixed(1);
  return out;
}

// ── Seeding the draft from stored targets ────────────────────────────────────

/** One-decimal percent strings for every class, from fractional targets. */
export function draftWeights(targets: Record<AssetClass, number>): Record<AssetClass, string> {
  return Object.fromEntries(
    ALL_ASSET_CLASSES.map(ac => [ac, ((targets[ac] ?? 0) * 100).toFixed(1)]),
  ) as Record<AssetClass, string>;
}

/** Child weights (percent) as stored — used to seed split proportions. */
export function childPct(targets: Record<AssetClass, number>, parent: AssetClass): Record<string, number> {
  return Object.fromEntries(childrenOf(parent).map(c => [c, (targets[c] ?? 0) * 100]));
}

/** Composite handle value for a parent: the children's subtotal when they carry the
 *  weight, else the parent's own target (so expanding distributes the parent amount). */
export function draftComposite(targets: Record<AssetClass, number>, parent: AssetClass): string {
  const sub = childrenOf(parent).reduce((s, c) => s + (targets[c] ?? 0), 0) * 100;
  return (sub > 0.001 ? sub : (targets[parent] ?? 0) * 100).toFixed(1);
}

/** Split proportions for every parent, from stored targets. */
export function draftSplits(targets: Record<AssetClass, number>): Record<string, Split> {
  return Object.fromEntries(PARENT_CLASSES.map(p => [p, deriveSplit(p, childPct(targets, p))]));
}

/** Composite handle strings for every parent, from stored targets. */
export function draftComposites(targets: Record<AssetClass, number>): Record<string, string> {
  return Object.fromEntries(PARENT_CLASSES.map(p => [p, draftComposite(targets, p)]));
}

// ── Reading the draft ────────────────────────────────────────────────────────

/** The classes that actually carry a target weight: an expanded parent's children,
 *  a collapsed parent itself, or a standalone class. Parents never double-count. */
export function effectiveLeaves(expanded: Record<string, boolean>): AssetClass[] {
  return TOP_LEVEL_CLASSES.flatMap(ac => (isParentClass(ac) && expanded[ac] ? [...childrenOf(ac)] : [ac]));
}

/** Sum of a parent's child weights (percent) in the draft. */
export function subTotalPct(weights: Record<string, string>, parent: AssetClass): number {
  return childrenOf(parent).reduce((s, c) => s + (parsePct(weights[c], 0)), 0);
}
