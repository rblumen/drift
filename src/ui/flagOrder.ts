/**
 * flagOrder.ts
 *
 * The one ordered list of advisory-flag kinds the Results tab and the exported
 * trade report both render (issue #306). Both surfaces take their order from
 * here, so a flag cannot appear on screen and be missing from the report that
 * trades are executed from.
 *
 * `Record<Flag['kind'], …>` below makes adding a flag kind to the engine a
 * compile error until it is placed here (or deliberately marked not shown).
 */

import type { Flag } from '../engine/types';

export type FlagKind = Flag['kind'];

/** Display order, most important first. WASH_SALE_RISK renders as one banner
 *  above the strips on Results and as one block at the top of the report. */
export const FLAG_DISPLAY_ORDER = [
  // #297: a failed engine self-check blocks the whole plan, so it leads.
  'ENGINE_CHECK_FAILED',
  'WASH_SALE_RISK',
  'EXCESS_CASH',
  'WITHDRAWAL_SHORTFALL',
  'NO_ELIGIBLE_ACCOUNT',
  'PROJECTED_OFF_TARGET',
  'FIVE_TWENTY_NINE_REBALANCE_LIMIT',
  'UNMAPPED_HOLDING',
  'TAXABLE_REBALANCE_AVOIDABLE',
  'TAXABLE_SALE',
  'BLEND_WEIGHTS_OFF',
  'BLENDED_FUND_OVERSELL',
  'BLENDED_FUND_SOLD',
  'BLENDED_FUND_BOUGHT',
  'PLACEMENT_SPILLOVER',
  'MISSING_COST_BASIS',
] as const satisfies readonly FlagKind[];

/** Kinds that are never listed: WITHIN_TOLERANCE only feeds the allocation table. */
export const FLAG_KINDS_NOT_LISTED = ['WITHIN_TOLERANCE'] as const satisfies readonly FlagKind[];

// Compile-time exhaustiveness: every Flag kind is listed or deliberately not.
type Covered = (typeof FLAG_DISPLAY_ORDER)[number] | (typeof FLAG_KINDS_NOT_LISTED)[number];
const _allKindsCovered: Record<FlagKind, true> = {} as Record<Covered, true>;
void _allKindsCovered;

/** Flags filtered to the listed kinds, in display order. */
export function orderFlags(flags: Flag[]): Flag[] {
  return FLAG_DISPLAY_ORDER.flatMap(kind => flags.filter(f => f.kind === kind));
}
