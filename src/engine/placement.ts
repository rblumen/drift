import type { Account, AssetClass, PlacementBucket, PlacementTarget, Strategy, Flag, SpilloverOccupant, ClassValues, ValuesByAccount } from './types.js';
import { ALL_ASSET_CLASSES } from './types.js';
import { accountBucket, accountSatisfiesPlacement, accountSatisfiesTarget, isTaxableAccount, targetTaxTreatment } from './placementHierarchy.js';
import { PARENT_CLASS } from './hierarchy.js';
import { EPSILON, zeroByClass } from './utils.js';

// Tiebreaker for classes with equal placement constraint counts.
// Primary sort is strategy.placement[ac].length ascending; this array resolves ties.
const PLACEMENT_TIEBREAK_ORDER: AssetClass[] = [
  'FIXED_INCOME',
  'ALTERNATIVES',
  'EMERGING_INTL',
  'DEVELOPED_INTL',
  'US_TOTAL_MARKET',
  'US_LARGE_CAP',
  'US_MID_CAP',
  'US_SMALL_CAP',
  'CASH',
];

/** Stock classes: US, developed international and emerging, with their sub-classes. */
const isEquity = (ac: AssetClass): boolean => {
  const top = PARENT_CLASS[ac] ?? ac;
  return top === 'US_TOTAL_MARKET' || top === 'DEVELOPED_INTL' || top === 'EMERGING_INTL';
};

/**
 * The ordered homes placement uses for a class: the strategy's list (at most two
 * choices, #419), then, for a stock class, the homes every stock class has
 * whether or not they are listed: any other tax-advantaged account, then taxable.
 *
 * Stocks that don't fit their listed choices go wherever there is room, sheltered
 * room first. Making that part of the list, not a later spill, matters for
 * ordering: a stock class then counts as more flexible than a class with only
 * tax-advantaged homes (alternatives, REITs, taxable bonds), so those are placed
 * first and get the sheltered room, and the stock class claims its room in the
 * first round (#302, #319). Before #419 the defaults spelled this out as a third
 * choice. Anything still unplaced after these spills into any account with room.
 *
 * A list that names taxable is used as written: the user has said where taxable
 * ranks. An empty list ("no preference") stays empty.
 */
export function placementTargetsOf(strategy: Strategy, ac: AssetClass): PlacementTarget[] {
  const listed = strategy.placement[ac] ?? ['TAX_ADVANTAGED', 'TAXABLE'];
  if (listed.length === 0 || !isEquity(ac) || listed.includes('TAXABLE')) return listed;
  const sheltered = listed.includes('TAX_ADVANTAGED')
    || (listed.includes('TAX_FREE') && listed.includes('TAX_DEFERRED'));
  return sheltered ? [...listed, 'TAXABLE'] : [...listed, 'TAX_ADVANTAGED', 'TAXABLE'];
}

const isFixedIncome = (ac: AssetClass): boolean =>
  ac === 'FIXED_INCOME' || PARENT_CLASS[ac] === 'FIXED_INCOME';

// UI code imports accountBucket from here.
export { accountBucket };

interface PlacementResult {
  // targetLocation[accountId][assetClass] = target dollar amount
  targetLocation: ValuesByAccount;
  placementFlags: Flag[];
}

/** Occupancy context for enriching PLACEMENT_SPILLOVER flags (issue #199).
 *  Optional — without it, spillover flags carry no preferredBucket/occupiedBy. */
interface SpilloverContext {
  /** Every household account, including locked ones. A locked account never
   *  appears in the placement list but its balance still fills its bucket. */
  allAccounts: Account[];
  /** Per-account frozen value that Step 4 excluded from free capacity —
   *  locked positions, within-tolerance classes, whole locked accounts —
   *  precomputed by rebalance.ts to mirror the capacity math exactly. */
  staticOccupants: Record<string, SpilloverOccupant[]>;
}

function partition<T>(arr: T[], pred: (x: T) => boolean): [T[], T[]] {
  const yes: T[] = [], no: T[] = [];
  for (const x of arr) (pred(x) ? yes : no).push(x);
  return [yes, no];
}

// Distributes `toPlace` dollars across `eligible` accounts using a
// concentrate-then-spill strategy: fills the largest-capacity account first,
// then spills the remainder to the next-largest, and so on.  This minimises
// the number of accounts touched per asset class (backlog #17).
// Mutates remainingCapacity and targetLocation.
function distributeConcentrate(
  eligible: Account[],
  toPlace: number,
  assetClass: AssetClass,
  remainingCapacity: Record<string, number>,
  targetLocation: ValuesByAccount,
): void {
  // Sort largest-capacity first so the single-account path is taken whenever
  // one account can absorb the entire need.
  const sorted = [...eligible].sort(
    (a, b) => remainingCapacity[b.id] - remainingCapacity[a.id],
  );
  let remaining = toPlace;
  for (const acct of sorted) {
    if (remaining <= EPSILON) break;
    const take = Math.min(remaining, remainingCapacity[acct.id]);
    targetLocation[acct.id][assetClass] += take;
    remainingCapacity[acct.id] -= take;
    remaining -= take;
  }
}

// Places `toPlace` dollars across all `eligible` accounts regardless of bucket,
// filling concentrate accounts first then the rest, largest-capacity-first within
// each group. Returns the dollars placed per destination bucket so the caller can
// decide whether to flag a spillover. Mutates remainingCapacity and targetLocation.
function distributeAnywhere(
  eligible: Account[],
  toPlace: number,
  assetClass: AssetClass,
  remainingCapacity: Record<string, number>,
  targetLocation: ValuesByAccount,
  preferFirst?: (a: Account) => boolean,
): Map<PlacementBucket, number> {
  const placedByBucket = new Map<PlacementBucket, number>();
  const [conc, rest] = partition(eligible, a => !!a.concentrateClasses?.includes(assetClass));
  const [preferred, others] = preferFirst ? partition(rest, preferFirst) : [rest, []];
  let remaining = toPlace;
  for (const group of [conc, preferred, others]) {
    if (group.length === 0 || remaining <= EPSILON) continue;
    const sorted = [...group].sort((a, b) => remainingCapacity[b.id] - remainingCapacity[a.id]);
    for (const acct of sorted) {
      if (remaining <= EPSILON) break;
      const take = Math.min(remaining, remainingCapacity[acct.id]);
      if (take <= EPSILON) continue;
      targetLocation[acct.id][assetClass] += take;
      remainingCapacity[acct.id] -= take;
      const bkt = accountBucket(acct.type);
      placedByBucket.set(bkt, (placedByBucket.get(bkt) ?? 0) + take);
      remaining -= take;
    }
  }
  return placedByBucket;
}

export function greedyPlace(
  accounts: Account[],
  accountCapacities: Record<string, number>,
  targetValue: ClassValues,
  effectiveAllowed: Record<string, Set<AssetClass>>,
  strategy: Strategy,
  spilloverContext?: SpilloverContext,
): PlacementResult {
  const remainingNeed: ClassValues = { ...targetValue };
  const remainingCapacity: Record<string, number> = { ...accountCapacities };
  const targetLocation: ValuesByAccount = {};
  const flags: Flag[] = [];

  for (const acct of accounts) {
    targetLocation[acct.id] = zeroByClass();
  }

  // #199 — describe what occupies the overflowed preferred target(s) so the
  // spillover flag can explain itself. Static occupants (locked / in-band value)
  // come from the caller; dynamic occupants are the classes this fill already
  // placed there. The spilled class's own placements are excluded — its own
  // dollars in its preferred home are the fill working as intended, not a blocker.
  const occupantsOf = (
    overflowed: PlacementTarget[],
    ac: AssetClass,
  ): { preferredBucket: PlacementTarget; occupiedBy: SpilloverOccupant[] } | undefined => {
    if (!spilloverContext || overflowed.length === 0) return undefined;
    const merged = new Map<string, SpilloverOccupant>();
    const add = (o: SpilloverOccupant) => {
      const key = o.kind === 'LOCKED_ACCOUNT' ? `A:${o.accountId}` : `${o.kind}:${o.assetClass}`;
      const prev = merged.get(key);
      if (!prev) { merged.set(key, { ...o }); return; }
      prev.amountUsd += o.amountUsd;
      if (prev.kind === 'LOCKED_POSITION' && o.kind === 'LOCKED_POSITION') {
        prev.tickers = [...new Set([...prev.tickers, ...o.tickers])];
      }
    };
    for (const a of spilloverContext.allAccounts) {
      if (!overflowed.some(t => accountSatisfiesPlacement(a, t))) continue;
      // Non-locked accounts that can't hold the class at all aren't part of the
      // overflow story — they were never a candidate home (mirrors the pass-1
      // eligibility check). A locked account occupies its bucket unconditionally.
      if (!a.locked && !effectiveAllowed[a.id]?.has(ac)) continue;
      for (const o of spilloverContext.staticOccupants[a.id] ?? []) add(o);
      if (a.locked) continue;
      for (const oc of ALL_ASSET_CLASSES) {
        if (oc === ac) continue;
        const placed = targetLocation[a.id]?.[oc] ?? 0;
        if (placed > EPSILON) add({ kind: 'PLACED_CLASS', assetClass: oc, amountUsd: placed });
      }
    }
    const occupiedBy = [...merged.values()]
      .filter(o => o.amountUsd > EPSILON)
      .sort((x, y) => y.amountUsd - x.amountUsd);
    return occupiedBy.length > 0 ? { preferredBucket: overflowed[0], occupiedBy } : undefined;
  };

  // Constraint count drives placement order: fewer eligible buckets = more
  // constrained = placed first. A missing entry defaults to the two-bucket
  // preference; an empty array ("no preference") is the least constrained of all
  // and is placed last (sentinel 99, safely above any real bucket count) so that
  // classes with a required home claim their preferred capacity first.
  const constraintCount = (ac: AssetClass): number => {
    const buckets = placementTargetsOf(strategy, ac);
    if (buckets.length === 0) return 99;
    return buckets.length;
  };

  // Hard eligibility comes before bucket preference (#302). A class that only some
  // accounts may hold (Principle 2) is more constrained than any placement
  // preference (Principle 6): placed late, it can find its only home already given
  // to a class that had other options, and the greedy fill never revisits that
  // choice — stranding the class, moving the household away from target, and
  // making the result depend on account order. So classes are ordered first by the
  // free capacity of the accounts allowed to hold them, smallest first. In a
  // household with no restrictions every class sees the same capacity, so the
  // bucket-preference order below is unchanged.
  const eligibleCapacity = (ac: AssetClass): number =>
    accounts.reduce((s, a) => s + (effectiveAllowed[a.id]?.has(ac) ? (accountCapacities[a.id] ?? 0) : 0), 0);
  const eligibleCap = Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, eligibleCapacity(ac)])) as ClassValues;

  // Sort most-constrained classes first, over EVERY asset class — not just the
  // tiebreak list. PLACEMENT_TIEBREAK_ORDER only resolves ties for equal constraint
  // counts; classes absent from it (e.g. the hierarchy sub-classes) still get placed,
  // ordered after the listed ones (sentinel 999). Iterating the tiebreak list directly
  // would silently drop any class not enumerated there.
  const tiebreakIndex = Object.fromEntries(PLACEMENT_TIEBREAK_ORDER.map((ac, i) => [ac, i]));
  const sortedClasses = [...ALL_ASSET_CLASSES].sort(
    (a, b) =>
      (Math.abs(eligibleCap[a] - eligibleCap[b]) > EPSILON ? eligibleCap[a] - eligibleCap[b] : 0) ||
      constraintCount(a) - constraintCount(b) ||
      (tiebreakIndex[a] ?? 999) - (tiebreakIndex[b] ?? 999) ||
      ALL_ASSET_CLASSES.indexOf(a) - ALL_ASSET_CLASSES.indexOf(b),
  );

  // Two phases over every class (#319). Phase 1 gives each class its preferred
  // homes (pass 1) in constraint order; only then does phase 2 spill what is left
  // anywhere (pass 2) and place no-preference classes. Running both passes per
  // class let an early class that overflowed its home take another class's
  // preferred space before that class had been placed at all.
  const overflowedByClass = new Map<AssetClass, PlacementTarget[]>();
  const targetsOf = (ac: AssetClass): PlacementTarget[] => placementTargetsOf(strategy, ac);

  // Phase 1 — preferred targets only.
  for (const ac of sortedClasses) {
    if (remainingNeed[ac] <= EPSILON) continue;

    const placementTargets = targetsOf(ac);
    // No preference: placed in phase 2, after every class with a home.
    if (placementTargets.length === 0) continue;

    // Pass 1 — try preferred targets in order. A target may be a broad tax-treatment
    // bucket, an intermediate bucket (TAX_DEFERRED / TAX_FREE), or a specific account
    // type (issue #89); an account is eligible when its type satisfies the target node.
    //
    // Spillover semantics: filling a later target is a spillover *only when an earlier,
    // higher-priority target actually existed in the household and overflowed*. If an
    // earlier target had no eligible account at all (the household simply has no Roth,
    // say), falling through to the next preference is forced placement — the effective
    // primary — not an overflow, so it is not flagged. This is why a TAX_ADVANTAGED-
    // preferred class landing in a Roth never flags: the Roth satisfies the primary
    // target outright.
    // Targets that existed in the household but overflowed, in priority order.
    // Non-empty ⇔ the old `priorHomeOverflowed` boolean; the list itself feeds
    // occupantsOf so the flag can say which home overflowed and why (#199).
    const overflowedTargets: PlacementTarget[] = [];
    for (let targetIdx = 0; targetIdx < placementTargets.length; targetIdx++) {
      const target = placementTargets[targetIdx];
      if (remainingNeed[ac] <= EPSILON) break;

      const eligible = accounts.filter(
        a => accountSatisfiesPlacement(a, target)
          && effectiveAllowed[a.id].has(ac)
          && remainingCapacity[a.id] > EPSILON,
      );
      // A target with no account that can ever hold this class is not a "home" that
      // overflowed — distinguish "doesn't exist / already full" from a real overflow by
      // checking whether any account satisfies the target at all (capacity aside).
      const targetHasAnyAccount = accounts.some(
        a => accountSatisfiesPlacement(a, target) && effectiveAllowed[a.id].has(ac),
      );
      if (eligible.length === 0) {
        // The home exists but is already full → a genuine overflow source for later spill.
        if (targetHasAnyAccount) overflowedTargets.push(target);
        continue;
      }

      // Fill accounts that concentrate this class first, then the rest.
      const [conc, rest] = partition(eligible, a => !!a.concentrateClasses?.includes(ac));
      let placed = 0;
      for (const group of [conc, rest]) {
        if (group.length === 0 || remainingNeed[ac] <= EPSILON) continue;
        const cap = group.reduce((s, a) => s + remainingCapacity[a.id], 0);
        if (cap <= EPSILON) continue;
        const toPlace = Math.min(remainingNeed[ac], cap);
        distributeConcentrate(group, toPlace, ac, remainingCapacity, targetLocation);
        remainingNeed[ac] -= toPlace;
        placed += toPlace;
      }

      // Spillover only when a real higher-priority home overflowed into this one.
      // Stocks landing in taxable after their earlier choices filled is the
      // ordinary case, not one worth a note (#419).
      if (overflowedTargets.length > 0 && placed > EPSILON && !(target === 'TAXABLE' && isEquity(ac))) {
        flags.push({
          kind: 'PLACEMENT_SPILLOVER', assetClass: ac, bucket: target, amountUsd: placed,
          ...occupantsOf(overflowedTargets, ac),
        });
      }
      // This target became a (possibly partial) home; if it can't absorb the remainder,
      // the next target down is a spill destination.
      if (remainingNeed[ac] > EPSILON) overflowedTargets.push(target);
    } // end pass 1
    overflowedByClass.set(ac, overflowedTargets);
  }

  // Phase 2 — leftovers, same class order.
  for (const ac of sortedClasses) {
    if (remainingNeed[ac] <= EPSILON) continue;

    // No preference (empty target list): the class has no required home, so place
    // it freely across every eligible account wherever capacity is largest. No
    // PLACEMENT_SPILLOVER flag — there is no preferred bucket to overflow from.
    // A genuine NO_ELIGIBLE_ACCOUNT still fires if no account can hold the class.
    if (targetsOf(ac).length === 0) {
      const eligible = accounts.filter(
        a => effectiveAllowed[a.id].has(ac) && remainingCapacity[a.id] > EPSILON,
      );
      if (eligible.length > 0) {
        const cap = eligible.reduce((s, a) => s + remainingCapacity[a.id], 0);
        const toPlace = Math.min(remainingNeed[ac], cap);
        distributeAnywhere(eligible, toPlace, ac, remainingCapacity, targetLocation);
        remainingNeed[ac] -= toPlace;
      }
      if (remainingNeed[ac] > EPSILON) {
        flags.push({ kind: 'NO_ELIGIBLE_ACCOUNT', assetClass: ac, amountUsd: remainingNeed[ac] });
        remainingNeed[ac] = 0;
      }
      continue;
    }

    // Pass 2 — spill into any eligible account (any bucket).
    const anyEligible = accounts.filter(
      a => effectiveAllowed[a.id].has(ac) && remainingCapacity[a.id] > EPSILON,
    );

    if (anyEligible.length === 0) {
      flags.push({ kind: 'NO_ELIGIBLE_ACCOUNT', assetClass: ac, amountUsd: remainingNeed[ac] });
      remainingNeed[ac] = 0;
      continue;
    }

    // Fill concentrated accounts first, then the rest — largest-capacity first
    // within each group (concentrate-then-spill, backlog #17). Spilled bonds try
    // tax-deferred space before the rest (#319): ordinary-income coupons are
    // sheltered there without spending Roth growth room. Every dollar placed
    // here is a spillover out of the preferred buckets, so flag it.
    const cap = anyEligible.reduce((s, a) => s + remainingCapacity[a.id], 0);
    const toPlace = Math.min(remainingNeed[ac], cap);
    const spillByBucket = distributeAnywhere(
      anyEligible, toPlace, ac, remainingCapacity, targetLocation,
      isFixedIncome(ac) ? a => accountSatisfiesTarget(a.type, 'TAX_DEFERRED') : undefined,
    );
    remainingNeed[ac] -= toPlace;

    // All destination buckets share the same overflow story: the pass-1
    // targets that existed but filled up. Compute the occupancy once.
    const occupancy = occupantsOf(overflowedByClass.get(ac) ?? [], ac);
    for (const [bucket, amountUsd] of spillByBucket) {
      // Equities that don't fit their tax-advantaged choices belong in taxable:
      // that is their ordinary home, not an overflow worth a note (#419).
      if (bucket === 'TAXABLE' && isEquity(ac)) continue;
      flags.push({ kind: 'PLACEMENT_SPILLOVER', assetClass: ac, bucket, amountUsd, ...occupancy });
    }
  }

  return { targetLocation, placementFlags: flags };
}

/**
 * Step 7.7 — Tax-aware sell shaping.
 *
 * After greedyPlace and the gap-fill (steps 7–7.5), scan for taxable sells on
 * TAX_ADVANTAGED-preferred asset classes and redirect them to TA accounts where
 * possible by performing a 4-way swap of Δ dollars:
 *
 *   targetLocation[T][ac] += Δ   T sells Δ less of ac  (keeps the position)
 *   targetLocation[A][ac] -= Δ   A's ac target shrinks  (A "absorbs" the sell)
 *   targetLocation[T][Y]  -= Δ   T buys Δ less of Y    (the per-account offset)
 *   targetLocation[A][Y]  += Δ   A buys Δ more of Y    (restores A's balance)
 *
 * Invariants preserved:
 *   • Σ_ac targetLocation[acct][ac] = freeCapacity[acct]   (per-account net-zero)
 *   • Σ_acct targetLocation[acct][ac]                       (household class totals)
 *
 * Constraints:
 *   • Δ ≤ targetLocation[A][ac]  → A's target never goes negative
 *   • Δ ≤ tBuyY                  → T's buy of Y only shrinks, never flips to a sell
 *   • ac prefers TAX_ADVANTAGED  → don't redirect FIXED_INCOME / CASH sells
 *   • A must be eligible for both ac and Y
 */
export function redirectTaxableSells(
  accounts: Account[],
  unlockedCurrent: ValuesByAccount,
  targetLocation: ValuesByAccount,
  effectiveAllowed: Record<string, Set<AssetClass>>,
  strategy: Strategy,
): void {
  const taxableAccounts = accounts.filter(isTaxableAccount);
  const taAccounts      = accounts.filter(a => accountBucket(a.type) === 'TAX_ADVANTAGED');

  for (const T of taxableAccounts) {
    for (const ac of ALL_ASSET_CLASSES) {
      // Only redirect sells of classes whose primary home is tax-advantaged. The
      // preference may be the broad bucket or a specific tier (TAX_DEFERRED / TAX_FREE,
      // issue #89) — all are sheltered homes, so all are eligible for redirect.
      const prefTarget = (strategy.placement[ac] ?? ['TAX_ADVANTAGED', 'TAXABLE'])[0];
      if (targetTaxTreatment(prefTarget, accounts) !== 'TAX_ADVANTAGED') continue;

      let toRedirect = unlockedCurrent[T.id][ac] - targetLocation[T.id][ac];
      if (toRedirect <= EPSILON) continue; // T is not selling this class

      for (const A of taAccounts) {
        if (toRedirect <= EPSILON) break;
        if (!effectiveAllowed[A.id].has(ac)) continue;
        // Quick pre-check: A must have some ac target to give up.
        if (targetLocation[A.id][ac] <= EPSILON) continue;

        // Iterate compensating classes Y: T has a net buy of Y and A can hold Y.
        for (const Y of ALL_ASSET_CLASSES) {
          if (toRedirect <= EPSILON) break;
          if (Y === ac) continue;

          // For TAXABLE-preferred classes (e.g. FIXED_INCOME), only allow as Y when
          // A already has a greedyPlace allocation for Y. That means FI was already
          // being put in A as a spillover — extending it is acceptable. Creating a
          // brand-new FI-in-TA position would silently undo the placement intent.
          const yPrefTarget = (strategy.placement[Y] ?? ['TAX_ADVANTAGED', 'TAXABLE'])[0];
          if (targetTaxTreatment(yPrefTarget, accounts) !== 'TAX_ADVANTAGED' && targetLocation[A.id][Y] <= EPSILON) continue;

          // Re-read live value — earlier Y iterations may have reduced it.
          const aAbsorbNow = targetLocation[A.id][ac];
          if (aAbsorbNow <= EPSILON) break; // A is exhausted for this ac

          const tBuyY = targetLocation[T.id][Y] - unlockedCurrent[T.id][Y];
          if (tBuyY <= EPSILON) continue; // T has no net buy of Y to use as offset
          if (!effectiveAllowed[A.id].has(Y)) continue;

          const redirect = Math.min(toRedirect, aAbsorbNow, tBuyY);
          if (redirect <= EPSILON) continue;

          targetLocation[T.id][ac] += redirect;
          targetLocation[A.id][ac] -= redirect;
          targetLocation[T.id][Y]  -= redirect;
          targetLocation[A.id][Y]  += redirect;

          toRedirect -= redirect;
        }
      }
    }
  }
}

/**
 * Step 7.8 — Unwind swaps that move classes between accounts for no placement
 * gain (issue #408, Goal 10).
 *
 * greedyPlace builds every class's location from scratch and never asks where a
 * class already sits. When two classes are equally entitled to the same room, the
 * first one placed takes it even if the other already holds it, and the reshuffle
 * comes out as trades: account A sells X to buy Y while account B buys X.
 *
 * For such a pair, shift m dollars with the same 4-way move redirectTaxableSells uses:
 *
 *   targetLocation[A][X] += m   A sells m less of X  (keeps what it holds)
 *   targetLocation[A][Y] -= m   A buys m less of Y
 *   targetLocation[B][X] -= m   B buys m less of X
 *   targetLocation[B][Y] += m   B takes the Y that A no longer buys
 *
 * Per-account totals and household class totals are unchanged, so the final
 * allocation is the same; only where X and Y sit changes, and at least 2m less
 * is traded (4m when B was also selling Y).
 *
 * Applied only when placement is no worse:
 *   • each class lands in a home it ranks at least as high (X in A vs B, Y in B
 *     vs A) — covers a class relocated between two accounts of the same tier; or
 *   • X and Y have identical preference lists, so exchanging their room is
 *     neutral: one moves up exactly as far as the other moves down.
 * and only when the hard constraints hold: A may hold X, B may hold Y, a
 * concentrate account keeps its class, and no leg is pushed past zero — so no
 * sell is created or enlarged anywhere (taxable accounts included).
 *
 * Spillover flags are re-attributed when a swap changes which class sits outside
 * its first choice. Mutates targetLocation and the flags array (flag objects are
 * replaced, not edited, so the caller can pass a copy and discard it).
 */
export function unwindNeutralSwaps(
  accounts: Account[],
  unlockedCurrent: ValuesByAccount,
  targetLocation: ValuesByAccount,
  effectiveAllowed: Record<string, Set<AssetClass>>,
  strategy: Strategy,
  flags: Flag[],
): void {
  const targetsOf = (ac: AssetClass): PlacementTarget[] => placementTargetsOf(strategy, ac);

  // How well an account suits a class: the index of the first preference it
  // satisfies. An account outside the list is a spill home, ranked after every
  // listed one; spilled bonds rank tax-deferred space ahead of the rest (#319).
  // A class with no preference is equally at home anywhere.
  const rank = (ac: AssetClass, acct: Account): number => {
    const targets = targetsOf(ac);
    if (targets.length === 0) return 0;
    const i = targets.findIndex(t => accountSatisfiesPlacement(acct, t));
    if (i >= 0) return i;
    return targets.length + (isFixedIncome(ac) && !accountSatisfiesTarget(acct.type, 'TAX_DEFERRED') ? 1 : 0);
  };
  const sameLists = (x: AssetClass, y: AssetClass): boolean => {
    const a = targetsOf(x), b = targetsOf(y);
    return isFixedIncome(x) === isFixedIncome(y) && a.length === b.length && a.every((t, i) => t === b[i]);
  };
  const concentrates = (acct: Account, ac: AssetClass) => !!acct.concentrateClasses?.includes(ac);

  const sell = (a: Account, ac: AssetClass) => unlockedCurrent[a.id][ac] - targetLocation[a.id][ac];
  const buy  = (a: Account, ac: AssetClass) => targetLocation[a.id][ac] - unlockedCurrent[a.id][ac];

  // Move m of a class's spillover flag from one class to the other when the swap
  // changed which of them sits in B outside its first choice.
  const reattribute = (B: Account, X: AssetClass, Y: AssetClass, m: number) => {
    const i = flags.findIndex(f =>
      f.kind === 'PLACEMENT_SPILLOVER' && f.assetClass === X && accountSatisfiesPlacement(B, f.bucket));
    if (i < 0) return;
    const from = flags[i] as Extract<Flag, { kind: 'PLACEMENT_SPILLOVER' }>;
    const moved = Math.min(m, from.amountUsd);
    if (from.amountUsd - moved <= EPSILON) flags.splice(i, 1);
    else {
      // Y gave up `moved` of the preferred room, so it occupies that much less of it.
      const occupiedBy = from.occupiedBy
        ?.map(o => o.kind === 'PLACED_CLASS' && o.assetClass === Y ? { ...o, amountUsd: o.amountUsd - moved } : o)
        .filter(o => o.amountUsd > EPSILON);
      const { occupiedBy: _was, ...rest } = from;
      flags[i] = { ...rest, amountUsd: from.amountUsd - moved, ...(occupiedBy?.length ? { occupiedBy } : {}) };
    }
    const to = flags.find((f): f is Extract<Flag, { kind: 'PLACEMENT_SPILLOVER' }> =>
      f.kind === 'PLACEMENT_SPILLOVER' && f.assetClass === Y && f.bucket === from.bucket);
    // Replace, never mutate: the caller may be working on a copy of the flag list.
    if (to) flags[flags.indexOf(to)] = { ...to, amountUsd: to.amountUsd + moved };
    else flags.push({
      kind: 'PLACEMENT_SPILLOVER', assetClass: Y, bucket: from.bucket, amountUsd: moved,
      ...(from.preferredBucket ? { preferredBucket: from.preferredBucket } : {}),
    });
  };

  // Full swaps first (B also sells Y: all four legs shrink), then the rest, so a
  // smaller saving never uses up room a larger one needed.
  for (const fullSwapOnly of [true, false]) {
    for (const A of accounts) {
      for (const B of accounts) {
        if (A.id === B.id) continue;
        for (const X of ALL_ASSET_CLASSES) {
          if (sell(A, X) <= EPSILON || buy(B, X) <= EPSILON) continue;
          if (!effectiveAllowed[A.id].has(X)) continue;
          if (concentrates(B, X) && !concentrates(A, X)) continue;
          for (const Y of ALL_ASSET_CLASSES) {
            if (Y === X) continue;
            if (!effectiveAllowed[B.id].has(Y)) continue;
            if (concentrates(A, Y) && !concentrates(B, Y)) continue;
            let m = Math.min(sell(A, X), buy(A, Y), buy(B, X));
            if (fullSwapOnly) m = Math.min(m, sell(B, Y));
            if (m <= EPSILON) continue;

            const dX = rank(X, A) - rank(X, B);   // ≤ 0: X is no worse off in A
            const dY = rank(Y, B) - rank(Y, A);   // ≤ 0: Y is no worse off in B
            if (!(dX <= 0 && dY <= 0) && !sameLists(X, Y)) continue;

            targetLocation[A.id][X] += m;
            targetLocation[A.id][Y] -= m;
            targetLocation[B.id][X] -= m;
            targetLocation[B.id][Y] += m;
            if (dX < 0 && dY > 0) reattribute(B, X, Y, m);
          }
        }
      }
    }
  }
}
