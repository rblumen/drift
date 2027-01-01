// src/ui/strategy/PlacementRulesCard.tsx — the Strategy tab's Placement rules
// card (#347, moved out of StrategyPanel.tsx unchanged): 1st / 2nd placement
// choice per asset class, with the household's accounts as specific targets.
import { useState } from 'react';
import type { Strategy, Account, AssetClass, PlacementTarget } from '../../engine/types';
import { DEFAULT_STRATEGY, MAX_PLACEMENT_CHOICES } from '../../engine/strategy';
import { ALL_ASSET_CLASSES } from '../../engine/types';
import { PARENT_CLASS, isParentClass, childrenOf } from '../../engine/hierarchy';
import { accountTarget, isAccountTarget, accountIdOf, descendantAccountTypes } from '../../engine/placementHierarchy';
import { AC_LABEL, BUCKET_LABEL } from '../fmt';
import { HelpTip } from '../HelpBox';
import { TOP_LEVEL_CLASSES } from '../targetsDraft';
import { IconChevronDown, IconChevronRight } from '../icons';

// One selectable placement option: a value plus its display label and nesting depth.
// depth 1 rows are specific-account leaves shown indented under their tax tier (#89 Phase 2).
type PlacementOption = { value: PlacementTarget; label: string; depth: 0 | 1 };

// Display label for any placement target — tier/bucket via BUCKET_LABEL, or the account's
// name for an account: leaf (falling back to a deleted-account marker if it's gone).
function labelForTarget(target: PlacementTarget, accounts: Account[]): string {
  if (isAccountTarget(target)) {
    const acct = accounts.find(a => a.id === accountIdOf(target));
    return acct ? acct.name : '⚠ deleted account';
  }
  return BUCKET_LABEL[target] ?? String(target);
}

// Placement-target options grouped hierarchically and filtered to the household (#89).
// The tax-advantaged group holds the broad bucket plus the tax-deferred / tax-free tiers,
// and each tier is followed by the specific accounts the household actually holds under it
// — so a rule can stay broad, pick a tier, or pin a single account. Tiers/buckets are
// always offered; only *specific-account* leaves are visibility-gated (we list real
// accounts only).
function buildPlacementOptionGroups(
  accounts: Account[],
): Array<{ label: string; options: PlacementOption[] }> {
  const accountLeaves = (tier: PlacementTarget): PlacementOption[] => {
    const types = descendantAccountTypes(tier);
    return accounts
      .filter(a => types.includes(a.type))
      .map(a => ({ value: accountTarget(a.id), label: a.name, depth: 1 as const }));
  };
  const tier = (t: PlacementTarget): PlacementOption => ({ value: t, label: BUCKET_LABEL[t], depth: 0 });

  return [
    { label: 'Taxable', options: [tier('TAXABLE'), ...accountLeaves('TAXABLE')] },
    {
      label: 'Tax-Advantaged',
      options: [
        tier('TAX_ADVANTAGED'),
        tier('TAX_DEFERRED'), ...accountLeaves('TAX_DEFERRED'),
        tier('TAX_FREE'), ...accountLeaves('TAX_FREE'),
      ],
    },
    { label: 'Education', options: [tier('EDUCATION'), ...accountLeaves('EDUCATION')] },
  ];
}

// Renders grouped <optgroup>/<option> for a placement <select>. `current` is the value the
// select is showing; if it's an account: leaf for a since-deleted account (not in any
// group), a fallback option is prepended so the stale rule stays visible and selectable.
function renderPlacementOptions(
  groups: Array<{ label: string; options: PlacementOption[] }>,
  current: PlacementTarget | '' | undefined,
  accounts: Account[],
) {
  const known = new Set(groups.flatMap(g => g.options.map(o => o.value)));
  const staleOption =
    current && isAccountTarget(current) && !known.has(current)
      ? <option key={current} value={current}>{labelForTarget(current, accounts)}</option>
      : null;
  return (
    <>
      {staleOption}
      {groups.map(group => (
        <optgroup key={group.label} label={group.label}>
          {group.options.map(o => (
            <option key={o.value} value={o.value}>
              {/* Account leaves sit one level under their tax tier; indent only (no glyph),
                  matching the Classify dropdown. Non-breaking spaces so the indent survives
                  <option> whitespace collapsing. */}
              {o.depth ? `\u00a0\u00a0\u00a0\u00a0${o.label}` : o.label}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  );
}

/**
 * One edit to a class's placement list. Picking a bucket sets that choice and
 * removes the bucket from any other choice, so a list never names a bucket twice.
 * Picking "none" removes that choice and every one after it: a later choice with
 * no earlier one has no meaning. Returns a new list.
 */
export function editPlacementList(
  list: readonly PlacementTarget[], slot: number, target: PlacementTarget | '',
): PlacementTarget[] {
  if (target === '') return dedupe(list.slice(0, slot));
  const next = [...list];
  next[Math.min(slot, next.length)] = target;
  const at = Math.min(slot, list.length);
  return dedupe(next.filter((t, i) => i === at || t !== target));
}

function dedupe(list: readonly PlacementTarget[]): PlacementTarget[] {
  return list.filter((t, i) => list.indexOf(t) === i);
}

const ORDINAL = ['1st', '2nd', '3rd'];
const ordinal = (i: number) => ORDINAL[i] ?? `${i + 1}th`;

interface Props {
  strategy: Strategy;
  setStrategy: (s: Strategy) => void;
  /** Household accounts — drives the per-account placement options (issue #89 Phase 2). */
  accounts: Account[];
  /** True when a class is targeted or held; such sub-classes get their own row. */
  heldOrTargeted: (ac: AssetClass) => boolean;
}

// ── Placement rules (editable) — collapsible kit card, same pattern as
// Target allocation above (#194 regression restore). ──────────────
export function PlacementRulesCard({ strategy, setStrategy, accounts, heldOrTargeted }: Props) {
  // Placement dropdown options, rebuilt when the household's accounts change so each tax
  // tier lists the specific accounts it contains (issue #89 Phase 2).
  const placementGroups = buildPlacementOptionGroups(accounts);

  // Card-level collapse state: in-memory, default open (#194 regression fix).
  const [placementCollapsed, setPlacementCollapsed] = useState(false);

  // Sentinel for the 1st-choice dropdown's "No preference" option.
  const NO_PREF = 'ANY';

  // Placement targets shown for a class. Sub-classes with no explicit entry inherit
  // their parent's current placement (so a child defaults to the parent preference).
  function placementBuckets(ac: AssetClass): PlacementTarget[] {
    if (strategy.placement[ac]) return strategy.placement[ac];
    const parent = PARENT_CLASS[ac];
    if (parent && strategy.placement[parent]) return strategy.placement[parent];
    return DEFAULT_STRATEGY.placement[ac] ?? [];
  }

  // A class lists at most two choices (#419), and the editor shows both. It still
  // shows every choice a strategy actually carries (#409): a listed bucket is
  // claimed in placement's first round and an unlisted one only in the later spill
  // (#319), so a hidden choice would change placement without the user seeing it.
  // Saved strategies are trimmed to two on load, so more appear only for a
  // strategy built some other way.
  const slotCount = Math.max(
    MAX_PLACEMENT_CHOICES,
    ...ALL_ASSET_CLASSES.map(ac => placementBuckets(ac).length),
  );

  function updatePlacement(ac: AssetClass, slot: number, target: PlacementTarget | '' | typeof NO_PREF) {
    // "No preference" → empty target list; the engine places the class freely.
    if (slot === 0 && target === NO_PREF) {
      setStrategy({ ...strategy, placement: { ...strategy.placement, [ac]: [] } });
      return;
    }
    setStrategy({
      ...strategy,
      placement: { ...strategy.placement, [ac]: editPlacementList(placementBuckets(ac), slot, target as PlacementTarget | '') },
    });
  }

  // Overwrite the entire placement map with the recommended asset-location defaults
  // (issue #89). This is the explicit opt-in: imported/saved selections are otherwise
  // preserved on load, so adopting the new defaults only happens when the user asks.
  function resetPlacementToRecommended() {
    setStrategy({ ...strategy, placement: { ...DEFAULT_STRATEGY.placement } });
  }

  return (
    <div className="space-y-2">
      <div className="overflow-hidden border border-line rounded-xl shadow-[0_1px_2px_rgba(8,40,85,.04)]">
        <div className={`flex items-center gap-3 bg-tint ${placementCollapsed ? '' : 'border-b border-line'}`}>
          <button
            className="flex-1 min-w-0 px-4 py-2 min-h-11 md:min-h-0 flex items-center gap-3 hover:bg-tint-cell transition-colors text-left"
            onClick={() => setPlacementCollapsed(c => !c)}
            aria-expanded={!placementCollapsed}
          >
            <span className="text-muted-2 inline-flex shrink-0">{placementCollapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}</span>
            <span className="font-mono text-[10px] tracking-[.12em] uppercase text-[#6b7685] truncate">Placement rules</span>
          </button>
          <span className="font-mono text-[10px] text-muted-3 px-4 py-2 shrink-0">Where each class prefers to live</span>
        </div>

        {!placementCollapsed && (
          <>
      <div className="px-4 pt-3 flex max-md:flex-col max-md:items-start items-center justify-between gap-x-3 gap-y-1">
        <p className="text-xs text-muted-1 max-w-xl">
          Preferred account home for each asset class. The engine fills the 1st choice first, then the 2nd. Stocks that fit in neither go wherever there is room: other tax-advantaged accounts first, then taxable. Tax-Advantaged can be left broad or drilled into Tax-Deferred (Traditional/401k) vs Tax-Free (Roth/HSA).
        </p>
        <button
          type="button"
          onClick={resetPlacementToRecommended}
          className="min-h-11 md:min-h-0 text-xs text-brand-600 hover:text-brand-800 hover:underline whitespace-nowrap shrink-0"
          title="Overwrite every placement rule with the recommended asset-location defaults (growth → Roth, taxable-coupon bonds → Traditional). Your current selections will be replaced."
        >
          Reset to recommended placement
        </button>
      </div>
      <div className="px-4 py-3">
        {/* Phones: each class reflows into a card (name, then its choices side by
            side, each with its own label), so the selects show their values (§5.10). */}
        <div className="overflow-x-auto"><table className="w-full text-sm">
          <thead className="max-md:hidden font-mono text-[10px] text-muted-3 uppercase tracking-[.06em] border-b border-line-2">
            <tr>
              <th className="px-4 py-1.5 text-left font-normal">Asset class</th>
              <th className="px-2 py-1.5 text-left font-normal">
                1st choice
                <HelpTip>
                  The engine fills accounts in this bucket first. If the bucket has enough
                  capacity, the entire class lands here and no spillover occurs.
                </HelpTip>
              </th>
              {Array.from({ length: slotCount - 1 }, (_, k) => k + 1).map(k => (
                <th key={k} className="px-2 py-1.5 text-left font-normal">
                  {ordinal(k)} choice
                  {k === 1 && (
                    <HelpTip>
                      Each further choice is used only when the ones before it are full or
                      have no eligible account. A bucket you list is claimed for this class
                      before any class spills over; "none" means whatever is left anywhere
                      is used as a last resort, and a PLACEMENT_SPILLOVER flag is emitted.
                      Disabled when the 1st choice is "No preference" (the class already
                      has no required home).
                    </HelpTip>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="max-md:block divide-y divide-line-3 text-[12.5px]">
            {TOP_LEVEL_CLASSES.flatMap(ac => {
              const renderRow = (cls: AssetClass, depth: 0 | 1) => {
                const buckets = placementBuckets(cls);
                const noPreference = buckets.length === 0;
                const isChild = depth > 0;
                const parent = PARENT_CLASS[cls];
                // A child with no explicit placement of its own inherits the parent's.
                const inherits = isChild && !strategy.placement[cls];
                return (
                  <tr key={cls} className={`max-md:flex max-md:flex-wrap max-md:gap-x-3 max-md:py-2.5 hover:bg-paper ${isChild ? 'bg-gray-50/40 max-md:pl-4' : ''}`}>
                    <td className={`max-md:block max-md:w-full max-md:px-0 max-md:pb-1 py-1.5 ${isChild ? 'pl-10 pr-4' : 'px-4'}`}>
                      <span className={isChild ? 'text-xs text-gray-500' : 'text-gray-700'}>
                        {AC_LABEL[cls]}
                      </span>
                      {inherits && (
                        <span className="ml-2 text-[10px] text-gray-400 italic">inherits {AC_LABEL[parent!]}</span>
                      )}
                    </td>

                    {/* 1st choice — required; "No preference" relaxes placement entirely */}
                    <td className="max-md:block max-md:w-full max-md:p-0 px-2 py-1.5">
                      <span className="md:hidden block font-mono text-[10px] uppercase tracking-[.06em] text-muted-3 mb-1">1st choice</span>
                      <select
                        value={noPreference ? NO_PREF : (buckets[0] ?? 'TAX_ADVANTAGED')}
                        onChange={e => updatePlacement(cls, 0, e.target.value as PlacementTarget | typeof NO_PREF)}
                        aria-label={`${AC_LABEL[cls]} — 1st placement choice`}
                        className="w-full md:max-w-[13rem] min-h-11 md:min-h-0 border border-gray-200 rounded px-2 py-1 text-[12.5px] bg-white hover:border-brand-400 focus:outline-none focus:ring-1 focus:ring-brand-400"
                      >
                        <option value={NO_PREF}>No preference</option>
                        {renderPlacementOptions(placementGroups, buckets[0], accounts)}
                      </select>
                    </td>

                    {/* Further choices — optional; "none" ends the list there. A choice
                        is offered only once the one before it is set. */}
                    {Array.from({ length: slotCount - 1 }, (_, k) => k + 1).map(k => (
                      <td key={k} className={`max-md:w-full max-md:pt-2 max-md:p-0 px-2 py-1.5 ${noPreference && k > 1 || (!noPreference && k > buckets.length) ? 'max-md:hidden' : 'max-md:block'}`}>
                        {!noPreference && k <= buckets.length && (
                          <span className="md:hidden block font-mono text-[10px] uppercase tracking-[.06em] text-muted-3 mb-1">{ordinal(k)} choice</span>
                        )}
                        {noPreference ? (
                          k === 1 && <span className="text-xs text-gray-400 italic">placed wherever capacity exists</span>
                        ) : k <= buckets.length && (
                          <select
                            value={buckets[k] ?? ''}
                            onChange={e => updatePlacement(cls, k, e.target.value as PlacementTarget | '')}
                            aria-label={`${AC_LABEL[cls]} — ${ordinal(k)} placement choice`}
                            className="w-full md:max-w-[13rem] min-h-11 md:min-h-0 border border-gray-200 rounded px-2 py-1 text-[12.5px] bg-white hover:border-brand-400 focus:outline-none focus:ring-1 focus:ring-brand-400 text-gray-500"
                          >
                            <option value="">— none —</option>
                            {renderPlacementOptions(placementGroups, buckets[k], accounts)}
                          </select>
                        )}
                      </td>
                    ))}
                  </tr>
                );
              };

              const rows = [renderRow(ac, 0)];
              // Sub-classes appear (indented, defaulting to the parent's placement) only
              // when they actually carry weight — held or individually targeted.
              if (isParentClass(ac)) {
                for (const child of childrenOf(ac)) {
                  if (heldOrTargeted(child)) rows.push(renderRow(child, 1));
                }
              }
              return rows;
            })}
          </tbody>
        </table></div>
      </div>
          </>
        )}
      </div>
    </div>
  );
}
