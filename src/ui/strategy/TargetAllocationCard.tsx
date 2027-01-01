// src/ui/strategy/TargetAllocationCard.tsx — the Strategy tab's Target allocation
// card (#347, moved out of StrategyPanel.tsx unchanged): the editable allocation
// table with compare bars, the target pie and the risk / diversification gauges.
// The draft weights and their commit logic stay in StrategyPanel, which passes
// them in; this card only renders and calls back.
import { useState } from 'react';
import type { AssetClass } from '../../engine/types';
import { ALL_ASSET_CLASSES } from '../../engine/types';
import { aggressiveness, diversification, herfindahl } from '../../engine/metrics';
import { isParentClass, childrenOf } from '../../engine/hierarchy';
import { AC_COLOR, AC_LABEL } from '../fmt';
import { WeightPie } from '../WeightPie';
import type { WeightSlice } from '../WeightPie';
import { parsePct } from '../parseInput';
import { TOP_LEVEL_CLASSES, type Split, isDefaultSplit, buildTargets, subTotalPct } from '../targetsDraft';
import { IconChevronDown, IconChevronRight, IconCheck, IconLockSplit, IconLockSplitOpen } from '../icons';

// Compare-bar cell: track #f1f3f6, a 6px navy current fill, and a 2×12px
// #2a3441 target tick. Widths are scaled so the busiest class (~45%) reads
// near full — a 50% ceiling keeps small sleeves visible.
function CompareBar({ currentPct, targetPct }: { currentPct: number; targetPct: number }) {
  const SCALE = 50; // % that maps to full bar width
  const cur = Math.min(currentPct / SCALE, 1) * 100;
  const tgt = Math.min(targetPct / SCALE, 1) * 100;
  return (
    <span className="relative block h-3.5" aria-hidden="true">
      <span className="absolute left-0 right-0 top-1 h-1.5 rounded-[3px]" style={{ background: '#f1f3f6' }} />
      <span className="absolute left-0 top-1 h-1.5 rounded-[3px]" style={{ width: `${cur}%`, background: '#0d3e7a' }} />
      <span className="absolute top-0 h-3 w-0.5" style={{ left: `calc(${tgt}% - 1px)`, background: '#2a3441' }} />
    </span>
  );
}

interface Props {
  /** Draft weight strings for every class (committed on blur by StrategyPanel). */
  weights: Record<AssetClass, string>;
  setWeights: (weights: Record<AssetClass, string>) => void;
  /** Per-parent UI state (see StrategyPanel). */
  expanded: Record<string, boolean>;
  linked: Record<string, boolean>;
  splits: Record<string, Split>;
  composites: Record<string, string>;
  currentWeights: Record<AssetClass, number>;
  /** The classes that carry a target weight (see targetsDraft.effectiveLeaves). */
  effectiveLeaves: AssetClass[];
  /** Sum of the effective-leaf weights, in percent, and whether it is within tolerance. */
  sum: number;
  sumOk: boolean;
  commitWeights: () => void;
  handleCompositeChange: (parent: AssetClass, val: string) => void;
  handleToggleLinked: (parent: AssetClass) => void;
  handleResetSplit: (parent: AssetClass) => void;
  handleExpand: (parent: AssetClass) => void;
  handleCollapse: (parent: AssetClass) => void;
  resetTargetsToDefaults: () => void;
  normalizeToHundred: () => void;
}

// ── Target allocation — collapsible kit card matching the Results
// household-allocation card (#194 stage-4 restyle dropped this;
// restored here): chevron in the tinted header, header-button
// toggles, collapsed = one-line header card, default open,
// in-memory state. The Current/Target legend lives in the header as
// a SIBLING of the toggle button so legend clicks never collapse
// the card.
export function TargetAllocationCard({
  weights, setWeights, expanded, linked, splits, composites, currentWeights,
  effectiveLeaves, sum, sumOk, commitWeights, handleCompositeChange, handleToggleLinked,
  handleResetSplit, handleExpand, handleCollapse, resetTargetsToDefaults, normalizeToHundred,
}: Props) {
  // Card-level collapse state (#194 regression fix — restore-only, matches the
  // Results household-allocation collapsible-card pattern: in-memory, default open).
  const [targetAllocCollapsed, setTargetAllocCollapsed] = useState(false);

  // Pie slices reflect the live (uncommitted) weight inputs so the chart updates as you type.
  const targetPieSlices: WeightSlice[] = ALL_ASSET_CLASSES.map(ac => ({
    label:  AC_LABEL[ac],
    weight: (parsePct(weights[ac], 0)) / 100,
    color:  AC_COLOR[ac],
  }));

  // Risk and concentration scores come from engine/metrics.ts (#334), applied to
  // the targets these inputs would save (collapsed parents and expanded children
  // only, so hidden values never count).
  const draftTargets = buildTargets(weights, expanded);

  // Risk-profile score: growth share vs defensive (FIXED_INCOME + its sub-classes
  // + CASH), as a share of the weights entered.
  const growthPct    = aggressiveness(draftTargets) * 100;
  const defensivePct = Math.max(0, 100 - growthPct);

  const { label: riskLabel, color: riskColor } = ((): { label: string; color: string } => {
    if (growthPct < 25) return { label: 'Very Conservative',     color: 'text-info'       };
    if (growthPct < 45) return { label: 'Conservative',          color: 'text-brand-500'  };
    if (growthPct < 65) return { label: 'Moderate',              color: 'text-ok'         };
    if (growthPct < 80) return { label: 'Moderately Aggressive', color: 'text-warn'       };
    if (growthPct < 95) return { label: 'Aggressive',            color: 'text-accent-ink' };
    return               { label: 'Very Aggressive',             color: 'text-danger'     };
  })();

  // Concentration: the Herfindahl index labels it; the gauge sits at the engine's
  // diversification score (0 = even across every class that can coexist, 1 = one class).
  const hhi = herfindahl(draftTargets);
  const concentrationScore = Math.round((1 - diversification(draftTargets)) * 100);
  const nLeaves = effectiveLeaves.length;
  const activeClasses = effectiveLeaves.filter(ac => (parsePct(weights[ac], 0)) >= 0.5).length;
  const maxWeight     = Math.max(...effectiveLeaves.map(ac => parsePct(weights[ac], 0)));

  const { label: diversLabel, color: diversColor } = ((): { label: string; color: string } => {
    if (hhi < 0.15) return { label: 'Well Diversified',        color: 'text-info'       };
    if (hhi < 0.25) return { label: 'Diversified',             color: 'text-ok'         };
    if (hhi < 0.35) return { label: 'Mod. Concentrated',       color: 'text-warn'       };
    if (hhi < 0.50) return { label: 'Concentrated',            color: 'text-accent-ink' };
    return               { label: 'Highly Concentrated',       color: 'text-danger'     };
  })();

  // Parent classes render with their sub-classes indented beneath; children are
  // injected as child rows, so iterate the top-level classes only.
  const subTotalOf = (parent: AssetClass) => subTotalPct(weights, parent);

  // Current household weight (%) for a class or a parent's family. Parents show
  // their subtotal when expanded (children carry the weight); a standalone/
  // collapsed class shows its own current weight.
  const currentPctOf = (ac: AssetClass): number => {
    if (isParentClass(ac) && expanded[ac]) {
      return childrenOf(ac).reduce((s, c) => s + (currentWeights[c] ?? 0), 0) * 100;
    }
    // A collapsed parent's "current" also folds in any child holdings so the
    // compare bar reflects the whole family, never an empty parent-only slice.
    if (isParentClass(ac)) {
      const own = (currentWeights[ac] ?? 0) * 100;
      const kids = childrenOf(ac).reduce((s, c) => s + (currentWeights[c] ?? 0), 0) * 100;
      return own + kids;
    }
    return (currentWeights[ac] ?? 0) * 100;
  };

  // Drift-toned color for the current% readout, matching the Results drift
  // palette: over target → accent orange, under → brand-500 steel, on → muted.
  const currentToneStyle = (currentPct: number, targetPct: number): React.CSSProperties => {
    const drift = currentPct - targetPct;
    if (drift > 0.05) return { color: '#e8600a' };   // over → accent
    if (drift < -0.05) return { color: '#1a5fa0' };   // under → brand-500
    return { color: '#8792a0' };                      // on target → muted-2
  };

  // The committed target% for a row (what the compare-bar tick sits at). Mirrors
  // the input value the user sees, so bar and box never disagree.
  const targetPctOf = (ac: AssetClass): number => {
    if (isParentClass(ac) && expanded[ac]) return subTotalOf(ac);
    return parsePct(weights[ac], 0);
  };

  return (
    <div className="space-y-2">
      <div className="overflow-hidden border border-line rounded-xl shadow-[0_1px_2px_rgba(8,40,85,.04)]">
        <div className={`flex items-center gap-3 bg-tint ${targetAllocCollapsed ? '' : 'border-b border-line'}`}>
          <button
            className="flex-1 min-w-0 px-4 py-2 min-h-11 md:min-h-0 flex items-center gap-3 hover:bg-tint-cell transition-colors text-left"
            onClick={() => setTargetAllocCollapsed(c => !c)}
            aria-expanded={!targetAllocCollapsed}
          >
            <span className="text-muted-2 inline-flex shrink-0">{targetAllocCollapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}</span>
            <span className="font-mono text-[10px] tracking-[.12em] uppercase text-[#6b7685] truncate">Target allocation</span>
          </button>
          <span className="flex items-center gap-3 font-mono text-[10px] text-muted-3 px-4 py-2 shrink-0" onClick={e => e.stopPropagation()}>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-sm" style={{ background: '#0d3e7a' }} />Current
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block w-3 h-0 border-t-2 border-dashed" style={{ borderColor: '#8792a0' }} />Target
            </span>
          </span>
        </div>

        {!targetAllocCollapsed && (
          <>
      {/* Phones: the pie stacks under the table instead of sitting beside it (§5.10). */}
      <div className="flex flex-col md:flex-row md:items-stretch">

        {/* ── Allocation table with inline compare bars ── */}
        <div className="flex-[1.15] min-w-0">
          <div className="overflow-x-auto px-4 py-1.5"><table className="w-full text-sm">
            <thead>
              <tr className="font-mono text-[10px] tracking-[.06em] uppercase text-muted-3 border-b border-line-2">
                <th className="py-1.5 text-left whitespace-nowrap font-normal">Asset class</th>
                <th className="py-1.5 text-left whitespace-nowrap font-normal">Target %</th>
                {/* Phones leave out the comparison bar; the Current column carries the number. */}
                <th className="max-md:hidden py-1.5 pl-3.5 text-left whitespace-nowrap font-normal">Current vs target</th>
                <th className="py-1.5 max-md:pl-2 text-right whitespace-nowrap font-normal">Current</th>
              </tr>
            </thead>
            <tbody>
              {TOP_LEVEL_CLASSES.flatMap(ac => {
                // ── Standalone class — a single editable row ──
                if (!isParentClass(ac)) {
                  const curPct = currentPctOf(ac);
                  const tgtPct = targetPctOf(ac);
                  return [(
                    <tr key={ac} className="border-b border-line-3 hover:bg-paper">
                      <td className="py-1.5">
                        <div className="flex items-center gap-2 md:whitespace-nowrap">
                          <span className="w-2 h-2 rounded-sm shrink-0" style={{ backgroundColor: AC_COLOR[ac] }} />
                          <span className="font-medium text-brand-ink">{AC_LABEL[ac]}</span>
                        </div>
                      </td>
                      <td className="py-1.5">
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            value={weights[ac]}
                            step="0.1"
                            min="0"
                            max="100"
                            onChange={e => setWeights({ ...weights, [ac]: e.target.value })}
                            onBlur={commitWeights}
                            aria-label={`${AC_LABEL[ac]} target weight (%)`}
                            className="w-14 min-h-11 md:min-h-0 border border-line rounded-[7px] bg-paper px-2 py-1 text-right font-mono text-[12px] text-brand-ink"
                          />
                          <span className="text-muted-3 text-xs">%</span>
                        </div>
                      </td>
                      <td className="max-md:hidden py-1.5 pl-3.5 pr-4"><CompareBar currentPct={curPct} targetPct={tgtPct} /></td>
                      <td className="py-1.5 text-right font-mono text-[12px]" style={currentToneStyle(curPct, tgtPct)}>
                        {curPct.toFixed(1)}
                      </td>
                    </tr>
                  )];
                }

                // ── Parent class row (with optional indented sub-class children) ──
                const isExpanded   = expanded[ac];
                const isLinked     = linked[ac];
                // Allow collapse when children actually carry weight (the user
                // distributed targets to them via "split"). When a parent is
                // force-expanded only because of current holdings — not because
                // the user split it — all child weight strings are '0.0' and
                // collapsing would silently zero the parent target, so block it.
                const canCollapse  = isExpanded &&
                  childrenOf(ac).some(c => (parsePct(weights[c], 0)) > 0.001);
                const subs         = childrenOf(ac);
                const defaultLabel = ac === 'US_TOTAL_MARKET'
                  ? 'Reset to Russell index weights (Large 67%, Mid 25%, Small 8%)'
                  : 'Reset to default split';
                const curPct = currentPctOf(ac);
                const tgtPct = targetPctOf(ac);

                const parentRow = (
                  <tr key={ac} className="border-b border-line-3 hover:bg-paper">
                    <td className="py-1.5">
                      <div className="flex flex-wrap md:flex-nowrap items-center gap-2 max-md:gap-x-3 md:whitespace-nowrap">
                        <span className="text-muted-2 inline-flex select-none">
                          {isExpanded ? <IconChevronDown size={10} /> : <IconChevronRight size={10} />}
                        </span>
                        <span className="w-2 h-2 rounded-sm shrink-0" style={{ backgroundColor: AC_COLOR[ac] }} />
                        <span className="font-medium text-brand-ink">{AC_LABEL[ac]}</span>
                        {isExpanded ? (
                          <>
                            <button
                              type="button"
                              onClick={() => handleToggleLinked(ac)}
                              title={isLinked
                                ? `Unlock split: edit ${subs.map(s => AC_LABEL[s]).join(' / ')} independently`
                                : 'Lock split: drive the sub-classes from a single total, keeping these proportions'}
                              aria-label={isLinked
                                ? `Unlock split: edit ${subs.map(s => AC_LABEL[s]).join(' / ')} independently`
                                : 'Lock split: drive the sub-classes from a single total, keeping these proportions'}
                              className={`tap inline-flex items-center px-1.5 py-0.5 rounded border transition-colors ${
                                isLinked
                                  ? 'border-brand-300 text-brand-600 bg-brand-50 hover:bg-brand-100 [--knock:#e8f0f9] hover:[--knock:#ccdcf0]'
                                  : 'border-line text-muted-2 hover:border-brand-300 hover:text-brand-600 hover:bg-brand-50 [--knock:#ffffff] hover:[--knock:#e8f0f9]'
                              }`}
                            >
                              {isLinked
                                ? <IconLockSplit knockout="var(--knock)" />
                                : <IconLockSplitOpen knockout="var(--knock)" />}
                            </button>
                            {isLinked && !isDefaultSplit(ac, splits[ac]) && (
                              <span className="text-[10px] text-muted-3">
                                custom ·{' '}
                                <button
                                  type="button"
                                  onClick={() => handleResetSplit(ac)}
                                  title={defaultLabel}
                                  className="underline hover:text-brand-600"
                                >
                                  reset
                                </button>
                              </span>
                            )}
                            {canCollapse && (
                              <button
                                type="button"
                                onClick={() => handleCollapse(ac)}
                                title="Collapse: fold the sub-classes back into a single target"
                                className="tap max-md:ml-2 text-[10px] text-muted-3 underline hover:text-brand-600"
                              >
                                merge
                              </button>
                            )}
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleExpand(ac)}
                            title={`Split into ${subs.map(s => AC_LABEL[s]).join(' / ')}`}
                            className="tap text-xs px-1.5 py-0.5 rounded border border-line text-muted-2 hover:border-brand-300 hover:text-brand-600 hover:bg-brand-50 transition-colors"
                          >
                            split
                          </button>
                        )}
                      </div>
                    </td>
                    <td className="py-1.5">
                      <div className="flex items-center gap-1">
                        {isExpanded && isLinked ? (
                          <input
                            type="number"
                            value={composites[ac]}
                            step="0.1"
                            min="0"
                            max="100"
                            onChange={e => handleCompositeChange(ac, e.target.value)}
                            onBlur={commitWeights}
                            aria-label={`${AC_LABEL[ac]} combined target weight (%)`}
                            className="w-14 min-h-11 md:min-h-0 border border-line rounded-[7px] bg-paper px-2 py-1 text-right font-mono text-[12px] text-brand-ink"
                          />
                        ) : isExpanded ? (
                          <input
                            type="number"
                            value={subTotalOf(ac).toFixed(1)}
                            readOnly
                            disabled
                            title={`Sum of ${subs.map(s => AC_LABEL[s]).join(' + ')} targets`}
                            aria-label={`${AC_LABEL[ac]} target weight, sum of sub-classes (%)`}
                            className="w-14 min-h-11 md:min-h-0 border border-line-2 rounded-[7px] px-2 py-1 text-right font-mono text-[12px] text-muted-3 bg-transparent cursor-not-allowed"
                          />
                        ) : (
                          <input
                            type="number"
                            value={weights[ac]}
                            step="0.1"
                            min="0"
                            max="100"
                            onChange={e => setWeights({ ...weights, [ac]: e.target.value })}
                            onBlur={commitWeights}
                            aria-label={`${AC_LABEL[ac]} target weight (%)`}
                            className="w-14 min-h-11 md:min-h-0 border border-line rounded-[7px] bg-paper px-2 py-1 text-right font-mono text-[12px] text-brand-ink"
                          />
                        )}
                        <span className="text-muted-3 text-xs">%</span>
                      </div>
                    </td>
                    <td className="max-md:hidden py-1.5 pl-3.5 pr-4"><CompareBar currentPct={curPct} targetPct={tgtPct} /></td>
                    <td className="py-1.5 text-right font-mono text-[12px]" style={currentToneStyle(curPct, tgtPct)}>
                      {curPct.toFixed(1)}
                    </td>
                  </tr>
                );

                if (!isExpanded) return [parentRow];

                // ── Sub-class rows — indented; editable only when unlinked ──
                const subRows = subs.map(sub => {
                  const subCur = (currentWeights[sub] ?? 0) * 100;
                  const splitCaption = isLinked && sub === subs[0] && isDefaultSplit(ac, splits[ac])
                    ? (ac === 'US_TOTAL_MARKET' ? 'split 67 / 25 / 8 · default' : 'default split')
                    : null;
                  return (
                  <tr key={sub} className="border-b border-line-3">
                    <td className="pl-6 py-1">
                      <span className="flex items-center gap-2 md:whitespace-nowrap">
                        <span className="w-1.5 h-1.5 rounded-sm shrink-0" style={{ backgroundColor: AC_COLOR[sub] }} />
                        <span className={`text-xs ${isLinked ? 'text-muted-3' : 'text-muted-1'}`}>{AC_LABEL[sub]}</span>
                      </span>
                    </td>
                    <td className="py-1">
                      <div className="flex items-center gap-1">
                        {isLinked ? (
                          <input
                            type="number"
                            value={weights[sub]}
                            readOnly
                            disabled
                            aria-label={`${AC_LABEL[sub]} target weight (%)`}
                            className="w-14 min-h-11 md:min-h-0 border border-line-2 rounded-[7px] px-2 py-0.5 text-right font-mono text-[11.5px] text-muted-3 bg-transparent cursor-not-allowed"
                          />
                        ) : (
                          <input
                            type="number"
                            value={weights[sub]}
                            step="0.1"
                            min="0"
                            max="100"
                            onChange={e => setWeights({ ...weights, [sub]: e.target.value })}
                            onBlur={commitWeights}
                            aria-label={`${AC_LABEL[sub]} target weight (%)`}
                            className="w-14 min-h-11 md:min-h-0 border border-line rounded-[7px] bg-paper px-2 py-0.5 text-right font-mono text-[11.5px]"
                          />
                        )}
                        <span className={`text-xs ${isLinked ? 'text-faint' : 'text-muted-3'}`}>%</span>
                      </div>
                    </td>
                    <td className="max-md:hidden py-1 pl-3.5 pr-4 font-mono text-[10px] text-faint">
                      {splitCaption}
                    </td>
                    <td className="py-1 text-right font-mono text-[11.5px] text-muted-2">
                      {subCur.toFixed(1)}
                    </td>
                  </tr>
                  );
                });

                return [parentRow, ...subRows];
              })}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4} className="pt-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-2 pt-2.5">
                    <span className={`font-mono text-[11px] inline-flex items-center gap-1 ${sumOk ? 'text-ok' : 'text-danger'}`}>
                      Sum {sum.toFixed(1)}% {sumOk ? <IconCheck size={12} /> : '⚠'}
                    </span>
                    <span className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={resetTargetsToDefaults}
                        title="Restore the built-in default target allocation"
                        className="min-h-11 md:min-h-0 font-sans text-[12px] font-medium text-muted-1 bg-white border border-line rounded-[7px] px-2.5 py-1 hover:border-muted-2 transition-colors whitespace-nowrap"
                      >
                        Reset to defaults
                      </button>
                      <button
                        type="button"
                        onClick={normalizeToHundred}
                        title="Proportionally rescale every target so they sum to exactly 100%"
                        className="min-h-11 md:min-h-0 font-sans text-[12px] font-semibold text-white bg-brand-600 border-none rounded-[7px] px-3 py-1 hover:bg-brand-700 transition-colors whitespace-nowrap"
                      >
                        Normalize to 100%
                      </button>
                    </span>
                  </div>
                </td>
              </tr>
            </tfoot>
          </table></div>
        </div>

        {/* ── Vertical divider ── */}
        <div className="h-px md:h-auto md:w-px md:self-stretch bg-line-2" />

        {/* ── Pie chart + risk profile — fills remaining space, vertically centred ── */}
        <div className="flex-[0.85] flex flex-col items-center justify-center gap-5 py-6 px-8">

          {/* Pie */}
          <div className="flex flex-col items-center gap-2">
            <span className="font-mono text-[10px] tracking-[.08em] uppercase text-muted-3">Target allocation</span>
            <WeightPie slices={targetPieSlices} size={200} />
          </div>

          {/* Risk-profile gauge */}
          <div className="w-full max-w-[200px] space-y-1.5 pt-4 border-t border-gray-100">
            <p className={`text-center text-xs font-semibold ${riskColor}`}>{riskLabel}</p>
            <div className="relative h-2 rounded-full overflow-visible" style={{
              // Kit tones, conservative → aggressive (#194 color fix): steel →
              // ok-green → gold → accent → danger.
              background: 'linear-gradient(to right, #7ba7c2, #1f8a5b, #c9a63f, #e8600a, #b3403a)',
            }}>
              <div
                className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-white border-2 border-muted-1 shadow-sm transition-all"
                style={{ left: `${Math.min(Math.max(growthPct, 2), 98)}%` }}
              />
            </div>
            <div className="flex justify-between font-mono text-[10px] text-faint leading-none">
              <span>Conservative</span>
              <span>Aggressive</span>
            </div>
            <p className="text-center font-mono text-[10px] text-muted-3 leading-none pt-0.5">
              {growthPct.toFixed(0)}% growth · {defensivePct.toFixed(0)}% defensive
            </p>
          </div>

          {/* Diversification gauge */}
          <div className="w-full max-w-[200px] space-y-1.5 pt-4 border-t border-gray-100">
            <p className={`text-center text-xs font-semibold ${diversColor}`}>{diversLabel}</p>
            <div className="relative h-2 rounded-full overflow-visible" style={{
              // Kit tones, concentrated → diversified (#194 color fix): the risk
              // ramp reversed — danger → accent → gold → ok-green → steel.
              background: 'linear-gradient(to right, #b3403a, #e8600a, #c9a63f, #1f8a5b, #7ba7c2)',
            }}>
              <div
                className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-white border-2 border-muted-1 shadow-sm transition-all"
                style={{ left: `${Math.min(Math.max(100 - concentrationScore, 2), 98)}%` }}
              />
            </div>
            <div className="flex justify-between font-mono text-[10px] text-faint leading-none">
              <span>Concentrated</span>
              <span>Diversified</span>
            </div>
            <p className="text-center font-mono text-[10px] text-muted-3 leading-none pt-0.5">
              {activeClasses} of {nLeaves} classes · {maxWeight.toFixed(0)}% largest
            </p>
          </div>

        </div>
      </div>

      {!sumOk && (
        <p className="px-4 pb-3 -mt-1 text-xs text-danger">
          Weights must sum to 100% (±0.1%). Adjust the values above, then click outside to apply — or use Normalize to 100%.
        </p>
      )}
          </>
        )}
      </div>
    </div>
  );
}
