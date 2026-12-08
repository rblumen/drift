import { useState, useEffect } from 'react';
import type { Strategy, Account, AssetClass } from '../engine/types';
import { DEFAULT_STRATEGY } from '../engine/strategy';
import { classGroup, childrenOf } from '../engine/hierarchy';
import { HelpBox, HelpDef, HelpSection } from './HelpBox';
import { parsePct, parseUsd } from './parseInput';
import { targetSumOk } from '../ingest/schema';
import {
  PARENT_CLASSES, type Split,
  deriveSplit, splitComposite, buildTargets, normalizeTargets, normalizeToHundredWeights,
  draftWeights, childPct as storedChildPct, draftComposite, effectiveLeaves as leavesOf, subTotalPct,
} from './targetsDraft';
import { TargetAllocationCard } from './strategy/TargetAllocationCard';
import { PlacementRulesCard } from './strategy/PlacementRulesCard';
import { RebalanceParams } from './strategy/RebalanceParams';

// The pure draft helpers live in targetsDraft.ts (#347); re-exported for existing callers.
export { buildTargets, normalizeTargets, normalizeToHundredWeights };

interface Props {
  strategy: Strategy;
  setStrategy: (s: Strategy) => void;
  /** Household accounts — drives the per-account placement options (issue #89 Phase 2). */
  accounts: Account[];
  currentWeights: Record<AssetClass, number>;
  /** Nominal weights the engine drives toward when tax adjustment is enabled —
   *  i.e. the nominal allocation required to satisfy strategy.targets in
   *  after-tax dollars (issue #7). When TA is off this is approximately equal
   *  to strategy.targets; when TA is on it diverges by the per-class taf at
   *  placement (Trad/401k haircut shifts equities up in the nominal mix). */
  taxAdjustedTargetWeights?: Record<AssetClass, number>;
}

export function StrategyPanel({ strategy, setStrategy, accounts, currentWeights, taxAdjustedTargetWeights }: Props) {

  // A child class "carries weight" when it is targeted or actually held — such a
  // parent is force-expanded (its sub-classes are real, not a hidden refinement).
  const heldOrTargeted = (ac: AssetClass) =>
    (strategy.targets[ac] ?? 0) > 1e-4 || (currentWeights[ac] ?? 0) > 1e-4;
  const forceExpanded = (parent: AssetClass) => childrenOf(parent).some(heldOrTargeted);

  const initWeights = () => draftWeights(strategy.targets);
  const childPct = (parent: AssetClass) => storedChildPct(strategy.targets, parent);
  const initComposite = (parent: AssetClass) => draftComposite(strategy.targets, parent);

  // Atomic targets for all classes (edit strings, committed on blur).
  const [weights, setWeights] = useState<Record<AssetClass, string>>(initWeights);

  // Per-parent UI state, keyed by parent class.
  //   expanded  — sub-class rows are shown and the weight lives in the children
  //   linked    — a single composite handle drives the children proportionally
  //   splits    — locked child proportions (preserved across link/unlink)
  //   composites— the composite handle's input string
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(PARENT_CLASSES.map(p => [p, forceExpanded(p)])));
  const [linked, setLinked] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(PARENT_CLASSES.map(p => [p, true])));
  const [splits, setSplits] = useState<Record<string, Split>>(() =>
    Object.fromEntries(PARENT_CLASSES.map(p => [p, deriveSplit(p, childPct(p))])));
  const [composites, setComposites] = useState<Record<string, string>>(() =>
    Object.fromEntries(PARENT_CLASSES.map(p => [p, initComposite(p)])));

  const [tolerance, setTolerance] = useState(String((strategy.toleranceAbs * 100).toFixed(1)));
  const [toleranceRel, setToleranceRel] = useState(
    String((strategy.toleranceRel * 100).toFixed(1)),
  );
  const [targetFraction, setTargetFraction] = useState(
    String((strategy.rebalanceTargetFraction * 100).toFixed(0)),
  );
  const [minTrade,  setMinTrade]  = useState(String(strategy.minTradeUsd));

  // Sync local state if strategy prop changes externally (e.g. JSON import).
  // We re-derive weights/splits/composites every time, but only *force-expand*
  // parents (never collapse) and never clobber the user's link/unlink choice —
  // that would discard in-session edits on every committed keystroke.
  useEffect(() => {
    setWeights(initWeights());
    setSplits(Object.fromEntries(PARENT_CLASSES.map(p => [p, deriveSplit(p, childPct(p))])));
    setComposites(Object.fromEntries(PARENT_CLASSES.map(p => [p, initComposite(p)])));
    setExpanded(prev => {
      const next = { ...prev };
      for (const p of PARENT_CLASSES) if (forceExpanded(p)) next[p] = true;
      return next;
    });
    setTolerance(String((strategy.toleranceAbs * 100).toFixed(1)));
    setToleranceRel(String((strategy.toleranceRel * 100).toFixed(1)));
    setTargetFraction(String((strategy.rebalanceTargetFraction * 100).toFixed(0)));
    setMinTrade(String(strategy.minTradeUsd));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberately keyed on the strategy prop only (see comment above); the helpers read local state that must not trigger a re-seed
  }, [strategy]);

  // The classes that actually carry a target weight: an expanded parent's children,
  // a collapsed parent itself, or a standalone class. Parents never double-count.
  const effectiveLeaves: AssetClass[] = leavesOf(expanded);

  const sum = effectiveLeaves.reduce((s, ac) => s + (parsePct(weights[ac], 0)), 0);
  const sumOk = targetSumOk(sum / 100);

  // Commit from explicit maps (used by expand/collapse handlers, which mutate weights
  // and expansion together). Skips the write when the total is outside the shared
  // tolerance (targetSumOk, the same one the schema uses) and rescales an in-tolerance
  // total to exactly 1, so what is stored is what the schema accepts on reload (#325).
  function commitFrom(w: Record<AssetClass, string>, exp: Record<string, boolean>) {
    const raw = buildTargets(w, exp);
    const total = Object.values(raw).reduce((s, v) => s + v, 0);
    if (!targetSumOk(total)) return;
    const targets = normalizeTargets(raw, total);
    setStrategy({
      ...strategy,
      targets,
      // A typed 0 is kept (0 = trade on any drift); only blank/non-numeric falls back (#307).
      toleranceAbs: parsePct(tolerance, 5) / 100,
      toleranceRel: parsePct(toleranceRel, 25) / 100,
      // Clamp into (0, 1]: 0 would demand exact targets and the schema rejects it.
      rebalanceTargetFraction: parsePct(targetFraction, 50, 1, 100) / 100,
      minTradeUsd:  parseUsd(minTrade, 250),
    });
  }

  function commitWeights() {
    if (!sumOk) return;
    commitFrom(weights, expanded);
  }

  function handleCompositeChange(parent: AssetClass, val: string) {
    setComposites(prev => ({ ...prev, [parent]: val }));
    setWeights(prev => ({ ...prev, ...splitComposite(parent, parsePct(val, 0), splits[parent]) }));
  }

  function handleToggleLinked(parent: AssetClass) {
    if (linked[parent]) {
      // Release: children keep their current values and become individually editable.
      setLinked(prev => ({ ...prev, [parent]: false }));
    } else {
      // Link: lock in the proportions implied by the current child values.
      const vals = Object.fromEntries(childrenOf(parent).map(c => [c, parsePct(weights[c], 0)]));
      const subTotal = childrenOf(parent).reduce((s, c) => s + (vals[c] as number), 0);
      setSplits(prev => ({ ...prev, [parent]: deriveSplit(parent, vals) }));
      setComposites(prev => ({ ...prev, [parent]: subTotal.toFixed(1) }));
      setLinked(prev => ({ ...prev, [parent]: true }));
    }
  }

  function handleResetSplit(parent: AssetClass) {
    const newSplit = { ...classGroup(parent)!.defaultWeights };
    setSplits(prev => ({ ...prev, [parent]: newSplit }));
    const total = parsePct(composites[parent], 0);
    const nextWeights = { ...weights, ...splitComposite(parent, total, newSplit) };
    setWeights(nextWeights);
    commitFrom(nextWeights, expanded);
  }

  // Expand a collapsed parent: split its own weight across the children using the
  // default proportions, then surface the (linked) sub-class rows.
  function handleExpand(parent: AssetClass) {
    const parentVal = parsePct(weights[parent], 0);
    const split = { ...classGroup(parent)!.defaultWeights };
    const nextWeights = { ...weights, [parent]: '0.0', ...splitComposite(parent, parentVal, split) };
    const nextExpanded = { ...expanded, [parent]: true };
    setSplits(prev => ({ ...prev, [parent]: split }));
    setComposites(prev => ({ ...prev, [parent]: parentVal.toFixed(1) }));
    setLinked(prev => ({ ...prev, [parent]: true }));
    setWeights(nextWeights);
    setExpanded(nextExpanded);
    commitFrom(nextWeights, nextExpanded);
  }

  // Collapse an expanded parent back to a single handle: fold the children's subtotal
  // up into the parent. Only available when no child is independently held/targeted.
  function handleCollapse(parent: AssetClass) {
    const subTotal = subTotalPct(weights, parent);
    const nextWeights = { ...weights, [parent]: subTotal.toFixed(1) };
    for (const c of childrenOf(parent)) nextWeights[c] = '0.0';
    const nextExpanded = { ...expanded, [parent]: false };
    setWeights(nextWeights);
    setExpanded(nextExpanded);
    commitFrom(nextWeights, nextExpanded);
  }

  // Restore the built-in default target allocation (the #194 "Reset to defaults"
  // footer control). The useEffect on `strategy` re-seeds weights/splits/composites
  // from the new targets, so this commits the defaults and lets local state follow.
  function resetTargetsToDefaults() {
    setStrategy({ ...strategy, targets: { ...DEFAULT_STRATEGY.targets } });
  }

  // Normalize to 100% — proportionally rescale every effective-leaf weight so
  // the targets sum to exactly 100%. A NEW control from the #194 design. Uses
  // the same commit path as manual edits (skips write only if it can't reach
  // ~1.0, which normalization guarantees). No-op when everything is already
  // zero (nothing to scale).
  function normalizeToHundred() {
    const total = effectiveLeaves.reduce((s, ac) => s + (parsePct(weights[ac], 0)), 0);
    if (total <= 0) return;
    const next = normalizeToHundredWeights(weights, effectiveLeaves) as Record<AssetClass, string>;
    // Keep any linked parent's composite handle in step with its rescaled children.
    const nextComposites = { ...composites };
    for (const p of PARENT_CLASSES) {
      if (expanded[p]) {
        nextComposites[p] = subTotalPct(next, p).toFixed(1);
      }
    }
    setWeights(next);
    setComposites(nextComposites);
    commitFrom(next, expanded);
  }

  return (
    <div className="flex flex-col gap-4">

      <HelpBox label="About the strategy">
        <p>
          The strategy has three parts: <strong>target allocation</strong> (how much of each asset class
          to hold), <strong>placement rules</strong> (which account type each class prefers), and{' '}
          <strong>rebalance parameters</strong> (when to act). All values are fully editable — defaults
          reflect a specific household and should be reviewed before first use.
        </p>

        <HelpSection title="Target allocation">
          <HelpDef term="US equity (57.5% default)">
            Set via a single "US Total Market" handle (split locked) or per cap-class. Unlock the
            split (the lock-over-pie button) to set custom Large/Mid/Small proportions; locking it
            again freezes those proportions and scales them together as you adjust the total.
            A "reset" link restores Russell index weights
            (Large Cap 67%, Mid Cap 25%, Small Cap 8%) if you want to return to the standard split.
          </HelpDef>
          <HelpDef term="Fixed Income (20% default)">
            Held as NY tax-free muni bonds (e.g. MUNY) in the taxable account by default.
          </HelpDef>
          <HelpDef term="Alternatives (2.5% default)">
            Crypto, precious metals, and similar. Routed to tax-advantaged accounts because these assets
            attract the less favorable collectibles tax treatment if sold in a taxable account.
          </HelpDef>
        </HelpSection>

        <HelpSection title="Placement rules">
          <p>
            Placement rules control which account type hosts each asset class. The engine fills the
            <strong> 1st-choice bucket</strong> first. If that bucket is full (or no eligible account
            exists), it spills to the <strong>2nd-choice bucket</strong>, and if that too is exhausted,
            to any remaining account.
          </p>
          <HelpDef term="No preference">
            Choosing <strong>No preference</strong> as the 1st choice removes placement guidance for
            that class entirely. The engine places it wherever capacity is largest, across any account
            type, and treats those placements as intentional — no PLACEMENT_SPILLOVER flag is emitted.
            Useful for tax-efficient, broadly-held classes (e.g. a total-market index fund) that work
            well in any account.
          </HelpDef>
          <HelpDef term="Why bonds in taxable (the default)?">
            Municipal bond interest is exempt from federal and NY state taxes, so holding munis in a
            taxable account is nearly as tax-efficient as holding them in an IRA — and it frees the
            tax-advantaged space for equities, where long-term compounding is most valuable.
          </HelpDef>
          <HelpDef term="When taxable outgrows the bond sleeve">
            Once the taxable accounts hold more than the Fixed Income target, they can no longer be
            bonds-only — something else has to fill the remainder. Adding Taxable as a 2nd-choice bucket
            for equities makes that overflow land where you expect it.
          </HelpDef>
        </HelpSection>

        <HelpSection title="Rebalance parameters">
          <HelpDef term="Absolute tolerance (±5pp default)">
            An asset class is in tolerance when its drift is within this many percentage points of
            target. Dominates for large sleeves (e.g. a 50% target with a 5pp band tolerates 45–55%).
          </HelpDef>
          <HelpDef term="Relative tolerance (±25% of target default)">
            A second band, expressed as a fraction of the class's own target. A 20% target with a 25%
            relative band tolerates 15–25%; a 2.5% target tolerates 1.875–3.125%. The engine uses
            whichever band is tighter — the canonical Bogleheads / Swedroe "5/25" rule. Set to 100%
            to disable (absolute band only).
          </HelpDef>
          <HelpDef term="Min trade size ($250 default)">
            Trade recommendations smaller than this dollar amount are dropped. Prevents dust-level orders
            that add transaction friction without meaningfully improving the allocation.
          </HelpDef>
          <HelpDef term="Rebalance target band (50% of tolerance default)">
            Tolerance decides <em>when</em> a class has drifted enough to rebalance; this decides
            <em> how close to ideal</em> it lands once it does. At the 50% default, a class is driven to
            within half its tolerance band rather than parked at the edge — so it has room to drift before
            the next rebalance re-triggers. Set to 100% to allow landing anywhere inside tolerance (more
            drift, fewer trades).
          </HelpDef>
        </HelpSection>
      </HelpBox>

      <TargetAllocationCard
        weights={weights}
        setWeights={setWeights}
        expanded={expanded}
        linked={linked}
        splits={splits}
        composites={composites}
        currentWeights={currentWeights}
        effectiveLeaves={effectiveLeaves}
        sum={sum}
        sumOk={sumOk}
        commitWeights={commitWeights}
        handleCompositeChange={handleCompositeChange}
        handleToggleLinked={handleToggleLinked}
        handleResetSplit={handleResetSplit}
        handleExpand={handleExpand}
        handleCollapse={handleCollapse}
        resetTargetsToDefaults={resetTargetsToDefaults}
        normalizeToHundred={normalizeToHundred}
      />

      <PlacementRulesCard
        strategy={strategy}
        setStrategy={setStrategy}
        accounts={accounts}
        heldOrTargeted={heldOrTargeted}
      />

      <RebalanceParams
        strategy={strategy}
        setStrategy={setStrategy}
        taxAdjustedTargetWeights={taxAdjustedTargetWeights}
        tolerance={tolerance}
        setTolerance={setTolerance}
        toleranceRel={toleranceRel}
        setToleranceRel={setToleranceRel}
        minTrade={minTrade}
        setMinTrade={setMinTrade}
        targetFraction={targetFraction}
        setTargetFraction={setTargetFraction}
        commitWeights={commitWeights}
      />
    </div>
  );
}
