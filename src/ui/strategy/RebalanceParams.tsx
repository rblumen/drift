// src/ui/strategy/RebalanceParams.tsx — the Strategy tab's Rebalance bands card
// (#347, moved out of StrategyPanel.tsx unchanged): the tolerance / min-trade /
// target-band inputs, the tax-advantaged-first and composite-buy switches, and the
// tax-adjusted allocation control. The input drafts stay in StrategyPanel, which
// commits them together with the target weights.
import { useState, useEffect } from 'react';
import type { Strategy, AssetClass } from '../../engine/types';
import { ALL_ASSET_CLASSES } from '../../engine/types';
import { AC_COLOR, AC_LABEL, fmtPct } from '../fmt';
import { HelpTip } from '../HelpBox';
import { Card } from '../card';

/**
 * Two-row 100%-normalized stacked bar comparing the user's target composition
 * interpreted **pre-tax** vs **tax-adjusted** (issue #7). The pre-tax bar is
 * the strategy targets as stated; the tax-adjusted bar is the nominal weights
 * required to achieve those same targets in after-tax dollars — equities held
 * in Traditional/401k get haircut, so hitting an after-tax target needs more
 * nominal $ in those classes than the stated percentage suggests.
 */
function AllocationCompareBars({
  preTax, taxAdjusted,
}: { preTax: Record<AssetClass, number>; taxAdjusted: Record<AssetClass, number> }) {
  // Classes appearing in either view, in the canonical asset-class order so
  // the segments line up visually between the two bars.
  const classes = ALL_ASSET_CLASSES.filter(ac => (preTax[ac] ?? 0) > 0.0005 || (taxAdjusted[ac] ?? 0) > 0.0005);
  if (classes.length === 0) return null;

  const renderBar = (label: string, weights: Record<AssetClass, number>) => {
    const total = classes.reduce((s, ac) => s + (weights[ac] ?? 0), 0);
    if (total <= 0) return null;
    return (
      <div className="flex items-center gap-3">
        <span className="text-xs text-gray-600 w-24 shrink-0 text-right">{label}</span>
        <div className="flex-1 h-5 bg-gray-100 rounded overflow-hidden flex">
          {classes.map(ac => {
            const share = (weights[ac] ?? 0) / total;
            if (share <= 0) return null;
            const prePct = preTax[ac] ?? 0;
            const taPct  = taxAdjusted[ac] ?? 0;
            const delta  = taPct - prePct;
            const sign   = delta >= 0 ? '+' : '';
            return (
              <div
                key={ac}
                className="h-full"
                style={{ width: `${share * 100}%`, backgroundColor: AC_COLOR[ac] }}
                title={`${AC_LABEL[ac]} — pre-tax ${fmtPct(prePct)} · tax-adjusted ${fmtPct(taPct)} (${sign}${(delta * 100).toFixed(1)}pp)`}
              />
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-1.5">
      {renderBar('Pre-tax', preTax)}
      {renderBar('Tax-adjusted', taxAdjusted)}
      <div className="flex flex-wrap gap-x-4 gap-y-1 pt-2 pl-[6.75rem]">
        {classes.map(ac => (
          <div key={ac} className="flex items-center gap-1.5 text-xs text-gray-500">
            <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: AC_COLOR[ac] }} />
            {AC_LABEL[ac]}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Tax-adjusted allocation control (issue #7). When enabled, the engine values
 * each account at its after-tax worth and rebalances against that view — so a
 * 60/40 target refers to after-tax wealth rather than nominal market value.
 */
function TaxAdjustmentControl({
  strategy, setStrategy, taxAdjustedTargetWeights,
}: {
  strategy: Strategy;
  setStrategy: (s: Strategy) => void;
  taxAdjustedTargetWeights?: Record<AssetClass, number>;
}) {
  const enabled = strategy.taxAdjustment?.enabled === true;
  const eff = strategy.taxAdjustment?.effectiveRateAtRetirement ?? 0.15;
  const ltcg = strategy.taxAdjustment?.marginalRateLTCG ?? 0.15;

  // Local string state so users can clear/edit the inputs without losing focus.
  const [effStr, setEffStr] = useState(String((eff * 100).toFixed(1)));
  const [ltcgStr, setLtcgStr] = useState(String((ltcg * 100).toFixed(1)));
  useEffect(() => { setEffStr(String((eff * 100).toFixed(1))); }, [eff]);
  useEffect(() => { setLtcgStr(String((ltcg * 100).toFixed(1))); }, [ltcg]);

  function commit(next: { enabled?: boolean; effPct?: string; ltcgPct?: string }) {
    const ta = {
      enabled: next.enabled ?? enabled,
      effectiveRateAtRetirement: Math.max(0, Math.min(1, (parseFloat(next.effPct ?? effStr) || 0) / 100)),
      marginalRateLTCG:          Math.max(0, Math.min(1, (parseFloat(next.ltcgPct ?? ltcgStr) || 0) / 100)),
    };
    setStrategy({ ...strategy, taxAdjustment: ta });
  }

  return (
    <div className="border-t border-gray-100 pt-3 space-y-3">
      <div className="flex items-start justify-between gap-4 max-w-2xl">
        <div>
          <div className="text-sm text-gray-700">Tax-adjusted allocation</div>
          <p className="text-xs text-gray-400 mt-0.5 max-w-md">
            Value each account at its after-tax worth before computing drift and
            target sizes. Roth, HSA, and 529 count at face value; Traditional/401k
            are haircut by your expected effective rate at retirement; taxable
            positions are haircut by the LTCG on their unrealized gain (cost basis
            required per position).
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          onClick={() => commit({ enabled: !enabled })}
          className={`tap relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
            enabled ? 'bg-brand-600' : 'bg-gray-300'
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
              enabled ? 'translate-x-6' : 'translate-x-1'
            }`}
          />
        </button>
      </div>

      {enabled && (
        <div className="grid grid-cols-2 gap-4 max-w-2xl pl-4 border-l-2 border-brand-100">
          <div>
            <label className="block text-xs text-gray-500 mb-1">
              Effective rate at retirement (Trad / 401k)
            </label>
            <div className="flex items-center gap-1">
              <input
                type="number"
                step="0.5"
                min="0"
                max="100"
                value={effStr}
                onChange={e => setEffStr(e.target.value)}
                onBlur={() => commit({ effPct: effStr })}
                className="w-20 border rounded px-2 py-1.5 min-h-11 md:min-h-0 text-sm text-right"
              />
              <span className="text-gray-400 text-xs">%</span>
            </div>
            <p className="text-xs text-gray-400 mt-1">
              Your expected effective tax rate in retirement (typically lower than
              your current marginal — withdrawals fill multiple brackets).
            </p>
          </div>
          <div>
            <label className="block text-xs text-gray-500 mb-1">
              Long-term capital gains rate (Taxable)
            </label>
            <div className="flex items-center gap-1">
              <input
                type="number"
                step="0.5"
                min="0"
                max="100"
                value={ltcgStr}
                onChange={e => setLtcgStr(e.target.value)}
                onBlur={() => commit({ ltcgPct: ltcgStr })}
                className="w-20 border rounded px-2 py-1.5 min-h-11 md:min-h-0 text-sm text-right"
              />
              <span className="text-gray-400 text-xs">%</span>
            </div>
            <p className="text-xs text-gray-400 mt-1">
              Federal LTCG. State tax and NIIT are out of scope.
            </p>
          </div>
        </div>
      )}

      {enabled && taxAdjustedTargetWeights && (
        <div className="max-w-2xl pl-4 border-l-2 border-brand-100 pt-1">
          <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-3">
            Target composition: pre-tax vs tax-adjusted
          </p>
          <AllocationCompareBars preTax={strategy.targets} taxAdjusted={taxAdjustedTargetWeights} />
          <p className="text-xs text-gray-400 mt-3">
            Both bars show your target. The top bar is the target as stated. The bottom bar is
            the nominal allocation required to achieve that same target in <em>after-tax</em>
            dollars — equities held in Traditional / 401k get haircut by the effective retirement
            rate, so you need a larger nominal share of them to hit an after-tax target.
          </p>
        </div>
      )}
    </div>
  );
}

interface Props {
  strategy: Strategy;
  setStrategy: (s: Strategy) => void;
  /** See StrategyPanel's prop of the same name (issue #7). */
  taxAdjustedTargetWeights?: Record<AssetClass, number>;
  /** Input drafts (strings), committed on blur through commitWeights. */
  tolerance: string;
  setTolerance: (v: string) => void;
  toleranceRel: string;
  setToleranceRel: (v: string) => void;
  minTrade: string;
  setMinTrade: (v: string) => void;
  targetFraction: string;
  setTargetFraction: (v: string) => void;
  commitWeights: () => void;
}

// ── Rebalance bands (numeric params + toggles + tax-adjustment) ─────────
export function RebalanceParams({
  strategy, setStrategy, taxAdjustedTargetWeights,
  tolerance, setTolerance, toleranceRel, setToleranceRel, minTrade, setMinTrade,
  targetFraction, setTargetFraction, commitWeights,
}: Props) {
  return (
    <Card title="Rebalance bands" meta="Bogleheads 5/25">
    <div className="px-4 py-4 space-y-3">
      <p className="text-[12.5px] leading-relaxed text-muted-1 max-w-2xl">
        A class trades only when it drifts more than{' '}
        <span className="font-mono text-brand-ink">±5pp absolute</span> or{' '}
        <span className="font-mono text-brand-ink">±25% relative</span> from target. Classes inside
        their band are left alone — no churn, no dust trades.
      </p>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 max-w-2xl">
        <div>
          <label className="block text-xs text-gray-500 mb-1">
            Absolute tolerance
            <span className="ml-1 text-gray-400">(±pp)</span>
            <HelpTip>
              A class is in tolerance when its drift is within this many percentage points of
              target. Dominates for large sleeves. Default ±5 pp.
            </HelpTip>
          </label>
          <div className="flex items-center gap-1">
            <input
              type="number"
              value={tolerance}
              step="0.5"
              min="0"
              max="20"
              onChange={e => setTolerance(e.target.value)}
              onBlur={commitWeights}
              aria-label="Absolute tolerance (percentage points)"
              className="w-20 border rounded px-2 py-1.5 min-h-11 md:min-h-0 text-sm text-right"
            />
            <span className="text-gray-400 text-xs">pp</span>
          </div>
          <p className="text-xs text-gray-400 mt-1">
            Percentage-point band around each target.
          </p>
        </div>
        <div>
          <label className="block text-xs text-gray-500 mb-1">
            Relative tolerance
            <span className="ml-1 text-gray-400">(±% of target)</span>
            <HelpTip>
              A second band expressed as a fraction of each class's own target. The engine uses
              whichever band is tighter — the Bogleheads / Swedroe "5/25" rule. Default ±25% of
              target. Set to 100% to disable (absolute band only).
            </HelpTip>
          </label>
          <div className="flex items-center gap-1">
            <input
              type="number"
              value={toleranceRel}
              step="5"
              min="0"
              max="100"
              onChange={e => setToleranceRel(e.target.value)}
              onBlur={commitWeights}
              aria-label="Relative tolerance (percent of target)"
              className="w-20 border rounded px-2 py-1.5 min-h-11 md:min-h-0 text-sm text-right"
            />
            <span className="text-gray-400 text-xs">%</span>
          </div>
          <p className="text-xs text-gray-400 mt-1">
            Tighter band on small targets.
          </p>
        </div>
        <div>
          <label className="block text-xs text-gray-500 mb-1">
            Min trade size ($)
            <HelpTip>
              Recommendations below this dollar amount are dropped. Prevents dust-level orders
              that add transaction overhead without meaningfully improving the allocation.
              Raise it if you want to reduce the number of trades per rebalance.
            </HelpTip>
          </label>
          <div className="flex items-center gap-1">
            <span className="text-gray-400 text-xs">$</span>
            <input
              type="number"
              value={minTrade}
              step="50"
              min="0"
              onChange={e => setMinTrade(e.target.value)}
              onBlur={commitWeights}
              aria-label="Minimum trade size (dollars)"
              className="w-24 border rounded px-2 py-1.5 min-h-11 md:min-h-0 text-sm text-right"
            />
          </div>
          <p className="text-xs text-gray-400 mt-1">
            Ignore trades smaller than this amount.
          </p>
        </div>
        <div>
          <label className="block text-xs text-gray-500 mb-1">
            Rebalance target band
            <span className="ml-1 text-gray-400">(% of tolerance)</span>
            <HelpTip>
              How close to the ideal mix a rebalance aims once a class drifts past
              tolerance. The engine lands within this fraction of the tolerance band —
              tighter than the trigger — so there's drift headroom before the next
              rebalance. Default 50% (half the band). 100% = land anywhere inside
              tolerance (more drift, fewer trades).
            </HelpTip>
          </label>
          <div className="flex items-center gap-1">
            <input
              type="number"
              value={targetFraction}
              step="10"
              min="1"
              max="100"
              onChange={e => setTargetFraction(e.target.value)}
              onBlur={commitWeights}
              aria-label="Rebalance target band (percent of tolerance)"
              className="w-20 border rounded px-2 py-1.5 min-h-11 md:min-h-0 text-sm text-right"
            />
            <span className="text-gray-400 text-xs">%</span>
          </div>
          <p className="text-xs text-gray-400 mt-1">
            Aim closer than the trigger band.
          </p>
        </div>
      </div>

      {/* Tax-advantaged-first toggle */}
      <div className="flex items-start justify-between gap-4 max-w-2xl border-t border-gray-100 pt-3">
        <div>
          <div className="text-sm text-gray-700">Tax-advantaged-first rebalancing</div>
          <p className="text-xs text-gray-400 mt-0.5 max-w-md">
            Exhaust rebalancing inside tax-advantaged accounts before recommending any
            taxable-account sale. Turn off to allow taxable sells — they'll be flagged as
            avoidable in Results.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={strategy.preferTaxAdvantagedRebalance}
          onClick={() => setStrategy({
            ...strategy,
            preferTaxAdvantagedRebalance: !strategy.preferTaxAdvantagedRebalance,
          })}
          className={`tap relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
            strategy.preferTaxAdvantagedRebalance ? 'bg-brand-600' : 'bg-gray-300'
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
              strategy.preferTaxAdvantagedRebalance ? 'translate-x-6' : 'translate-x-1'
            }`}
          />
        </button>
      </div>

      {/* Composite buys toggle (issue #49) */}
      <div className="flex items-start justify-between gap-4 max-w-2xl border-t border-gray-100 pt-3">
        <div>
          <div className="text-sm text-gray-700">Composite buys</div>
          <p className="text-xs text-gray-400 mt-0.5 max-w-md">
            Collapse several asset-class buys into one purchase of a blended fund
            (target-date, balanced) the account already holds, when the fund's
            composition matches. Fewer trades; only held funds with a known
            decomposition are used.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={strategy.preferCompositeBuys}
          onClick={() => setStrategy({
            ...strategy,
            preferCompositeBuys: !strategy.preferCompositeBuys,
          })}
          className={`tap relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
            strategy.preferCompositeBuys ? 'bg-brand-600' : 'bg-gray-300'
          }`}
        >
          <span
            className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
              strategy.preferCompositeBuys ? 'translate-x-6' : 'translate-x-1'
            }`}
          />
        </button>
      </div>

      {/* Tax-adjusted allocation (issue #7) */}
      <TaxAdjustmentControl
        strategy={strategy}
        setStrategy={setStrategy}
        taxAdjustedTargetWeights={taxAdjustedTargetWeights}
      />
    </div>
    </Card>
  );
}
