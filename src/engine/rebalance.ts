import type { Account, Position, Strategy, RebalanceResult, AssetClass, Flag, FundDecomposition, Trade, SpilloverOccupant, ClassValues, ValuesByAccount } from './types.js';
import { ALL_ASSET_CLASSES } from './types.js';
import { makeClassifier } from './classify.js';
import { rollup } from './rollup.js';
import { resolveTradeVehicles } from './resolve.js';
import { nativeAllocationByAccount, projectedNativeAllocationByAccount } from './nativeAllocation.js';
import { consolidateParentClasses, childrenOf, PARENT_CLASS, synthesizeImplicitDecompositions, normalizeDecompositions, blendWeightsOff, blendWeightSum } from './hierarchy.js';
import { greedyPlace, redirectTaxableSells, unwindNeutralSwaps } from './placement.js';
import { isTaxableAccount } from './placementHierarchy.js';
import { fillOrdered } from './cashfill.js';
import { deriveAdvisoryFlags } from './advisoryFlags.js';
import { EPSILON, decompositionFor, effectiveTolerance, targetTolerance, zeroByClass } from './utils.js';
import { checkAccountNets, checkDriftNotWorse } from './selfCheck.js';
import {
  findMissingCostBasis,
  buildTaxAdjustContext,
  buildSlotTaf,
  convertTradeToNominal,
  correctAccountNets,
  type TaxAdjustContext,
} from './taxAdjust.js';
import { computeWithdrawalAllocations } from './withdrawal.js';
import { blendedSlots, synthesizeBlendedFundSells, synthesizeCompositeBuys } from './blendedFunds.js';
import { minimizeTrades } from './minimizeTrades.js';
import { sweepSlivers } from './sweepSlivers.js';
import { buildResult, surfaceIdleCash } from './result.js';

// UI code imports the withdrawal helpers from here.
export { defaultWithdrawalPriority, withdrawalPriorityOf, isWithdrawalEligible } from './withdrawal.js';

export function rebalance(
  accounts: Account[],
  positions: Position[],
  strategy: Strategy,
  tickerOverrides: Record<string, AssetClass> = {},
  decompositions: Record<string, FundDecomposition> = {},
  freeCash: number = 0,
  plannedWithdrawal: number = 0,
): RebalanceResult {
  const classify = makeClassifier(tickerOverrides);

  // A held broad fund (total-market, broad bond, developed-intl, alternatives) is
  // treated as an implicit single-sleeve blended fund, so its sleeve trades go
  // through the blended-fund path and carry the fund's own label (#215). Explicit
  // decompositions win; leaf-classified funds get none. Blended-fund weights are
  // normalized to sum to 1 first (#321). Synthesis keys on ticker, not value, so
  // it reads the original (pre-tax-scaling) positions.
  // A held blend that was off by more than rounding is still scaled, and flagged.
  const heldTickers = new Set(positions.map(p => p.ticker));
  const blendsOff: Flag[] = Object.entries(decompositions)
    .filter(([ticker, d]) => heldTickers.has(ticker) && blendWeightsOff(d))
    .map(([ticker, d]) => ({ kind: 'BLEND_WEIGHTS_OFF', ticker, weightSum: blendWeightSum(d) }));
  decompositions = synthesizeImplicitDecompositions(positions, normalizeDecompositions(decompositions), classify);

  // Normalize targets to a complete map over ALL_ASSET_CLASSES. A class omitted
  // from strategy.targets means a 0% allocation; without this, reading an absent
  // key yields `undefined`, and `Math.abs(weight - undefined)` is NaN — which would
  // poison the tolerance check, target sizing, and placement scale, silently zeroing
  // out every trade. Schema-parsed strategies are always complete (Zod fills 0
  // defaults); this guards engine callers that build a partial targets object.
  strategy = {
    ...strategy,
    targets: Object.fromEntries(
      ALL_ASSET_CLASSES.map(ac => [ac, strategy.targets[ac] ?? 0]),
    ) as ClassValues,
  };

  const flags: Flag[] = [...blendsOff];

  // Are we in drawdown mode? A planned withdrawal or any forced RMD turns the run
  // into a net cash-raising rebalance. This disables the within-tolerance skip
  // below so the engine actually sells down to the (reduced) post-withdrawal
  // targets rather than leaving balanced classes untouched.
  const inDrawdown = plannedWithdrawal > EPSILON || accounts.some(a => (a.rmdDueUsd ?? 0) > 0);
  // Per-account dollars withdrawn (RMD + discretionary), surfaced in the result.
  // A transfer *out* of the account (issues #84/#87).
  const withdrawalByAccount: Record<string, number> = {};

  // Per-account in-account idle cash (the user-provided `newCash`), captured
  // BEFORE Steps 0a/0b mutate `accounts`. Deploying it is an intra-account
  // conversion (balance-neutral), so it is NOT a transfer — it surfaces under CASH
  // in the per-account "Before" breakdown but contributes nothing to the Net
  // (issues #84/#87). Distinct from depositByAccount below.
  const idleCashByAccount: Record<string, number> = {};
  for (const a of accounts) idleCashByAccount[a.id] = a.newCash ?? 0;

  // Per-account household free cash deposited into the account (Step 0b below). A
  // transfer *into* the account — new external money that changes the balance.
  const depositByAccount: Record<string, number> = {};

  // Step 0a — Drawdown: raise the withdrawal (Σ RMD + the additional amount) by
  // assigning a NEGATIVE net flow to the chosen accounts. A withdrawal is just a
  // negative newCash — Principle #3 (per-account net = newCash) already supports
  // it, and Step 8.5's net-correction enforces it exactly. The class-level split
  // is left to greedyPlace targeting the reduced post-withdrawal weights, which is
  // what keeps the sells allocation-preserving; account selection is controlled
  // entirely by which accounts receive the negative newCash (RMD-first, then
  // priority order). sellable = unlocked, mapped position value (the only
  // holdings the engine can actually trade to raise cash). Blended funds (issue
  // #40) count toward sellable — they're sold as a unit, with the proportional
  // sub-class deltas synthesized by Step 8.7 below.
  //
  // Runs BEFORE the deposit pass so free cash can offset the resulting sells
  // (minimizing net cash movement — see Step 0b).
  if (inDrawdown) {
    const sellable: Record<string, number> = {};
    for (const a of accounts) sellable[a.id] = 0;
    for (const pos of positions) {
      if (pos.locked) continue;
      const acct = accounts.find(a => a.id === pos.accountId);
      if (!acct || acct.locked) continue;
      if (decompositionFor(decompositions, pos.ticker)) {
        // Blended fund — sellable as a whole; Step 8.7 enforces proportionality.
        sellable[pos.accountId] += pos.marketValue;
        continue;
      }
      if (classify(pos.ticker) === null) continue;            // unmapped — not tradeable
      sellable[pos.accountId] += pos.marketValue;
    }
    const { alloc, flags: withdrawalFlags } = computeWithdrawalAllocations(accounts, sellable, plannedWithdrawal);
    flags.push(...withdrawalFlags);
    Object.assign(withdrawalByAccount, alloc);
    accounts = accounts.map(a =>
      alloc[a.id] !== undefined
        ? { ...a, newCash: (a.newCash ?? 0) - alloc[a.id] }
        : a,
    );
  }

  // Step 0b — Distribute household free cash to deposit-eligible accounts.
  // Concentrate-then-spill (backlog #37): deploy the cash into the single
  // largest-capacity eligible account first, spilling to the next only when that
  // account's depositLimitUsd cap is reached. This minimizes the number of
  // accounts touched (PRINCIPLES.md #10/#11) — spreading cash pro-rata would
  // force every funded account to a net buy without improving the allocation,
  // since greedyPlace already places each class in its tax-correct account.
  //
  // Deposits and withdrawals are independent passes that net through each
  // account's newCash (issue #14 review). Capacity ordering adds back any
  // withdrawal allocation so deposit routing is identical to a no-withdrawal run
  // — a withdrawing account is still ranked by its real (pre-withdrawal) size.
  //
  // Whatever can't be placed (free cash exceeds the sum of all caps) surfaces as
  // EXCESS_CASH. Locked accounts and accounts with acceptsDeposits === false are
  // excluded; an account with depositLimitUsd === 0 is treated as closed.
  if (freeCash > 0) {
    const baseValue: Record<string, number> = {};
    for (const acct of accounts) baseValue[acct.id] = (acct.newCash ?? 0) + (withdrawalByAccount[acct.id] ?? 0);
    for (const pos of positions) baseValue[pos.accountId] = (baseValue[pos.accountId] ?? 0) + pos.marketValue;

    const eligible = accounts.filter(a =>
      !a.locked &&
      a.acceptsDeposits !== false &&
      (a.depositLimitUsd === undefined || a.depositLimitUsd > 0),
    );

    if (eligible.length === 0) {
      flags.push({ kind: 'EXCESS_CASH', amountUsd: freeCash });
    } else {
      // Largest capacity first; tie-break by id for determinism.
      const order = [...eligible]
        .sort((a, b) => (baseValue[b.id] ?? 0) - (baseValue[a.id] ?? 0) || a.id.localeCompare(b.id))
        .map(a => a.id);
      const capOf: Record<string, number> = {};
      for (const a of eligible) capOf[a.id] = a.depositLimitUsd ?? Infinity;

      const { alloc, residual } = fillOrdered(order, id => capOf[id], freeCash);

      if (residual > 0) flags.push({ kind: 'EXCESS_CASH', amountUsd: residual });
      // Record the deposit (transfer in) per account before folding it into newCash.
      for (const id of Object.keys(alloc)) {
        if (alloc[id] > EPSILON) depositByAccount[id] = alloc[id];
      }
      accounts = accounts.map(a =>
        alloc[a.id] !== undefined
          ? { ...a, newCash: (a.newCash ?? 0) + alloc[a.id] }
          : a,
      );
    }
  }

  // ── Tax adjustment (issue #7) ──────────────────────────────────────────────
  //
  // When enabled, scale positions and newCash to after-tax dollars so the rest
  // of the engine pipeline (rollup, drift, target sizing, placement, trades)
  // runs in TA space. We also keep a nominal rollup snapshot taken from the
  // original inputs so the result can expose nominal currentWeights and
  // projected weights alongside the TA view, and so trade deltas can be
  // converted back to nominal at the end via the per-(account, direction)
  // factor in taCtx.
  const ta = strategy.taxAdjustment;
  const taEnabled = ta?.enabled === true;
  let taCtx: TaxAdjustContext | null = null;
  const originalAccounts: Account[] = accounts;
  const originalPositions: Position[] = positions;
  let nominalCurrentValue: ClassValues | null = null;
  let nominalHouseholdValue: number | null = null;
  let nominalValueByAccount: ValuesByAccount | null = null;
  const originalNewCash: Record<string, number> = {};
  if (taEnabled) {
    for (const a of accounts) originalNewCash[a.id] = a.newCash ?? 0;
    // Nominal snapshot for the result API (currentWeights, projectedWeights).
    const nomRoll = rollup(accounts, positions, classify, decompositions);
    consolidateParentClasses(strategy.targets, nomRoll.currentValue, nomRoll.currentValueByAccount, nomRoll.lockedValueByAccount, nomRoll.blendedValueByAccount);
    nominalCurrentValue = nomRoll.currentValue;
    nominalHouseholdValue = nomRoll.householdValue;

    // Emit MISSING_COST_BASIS for each taxable position lacking usable basis.
    // The engine falls back to B = V (no haircut) for these, so the run still
    // succeeds — the flag is purely advisory.
    for (const m of findMissingCostBasis(accounts, positions)) {
      flags.push({ kind: 'MISSING_COST_BASIS', accountId: m.accountId, ticker: m.ticker });
    }

    nominalValueByAccount = nomRoll.currentValueByAccount;
    taCtx = buildTaxAdjustContext(accounts, positions, ta!);
    accounts  = taCtx.scaledAccounts;
    positions = taCtx.scaledPositions;
  }

  const {
    householdValue, currentValue, currentValueByAccount,
    accountValues, lockedValueByAccount, blendedValueByAccount, unmappedTickers,
  } = rollup(accounts, positions, classify, decompositions);

  // Parent-class consolidation (issue #36).
  // When a parent class is the target level (parent target > 0, all children = 0),
  // child-class holdings should count toward the parent rather than appearing as
  // unsolicited positions. Example: user holds GLD (PRECIOUS_METALS) and targets
  // ALTERNATIVES: 2.5% — after consolidation, GLD's value counts as ALTERNATIVES.
  consolidateParentClasses(
    strategy.targets,
    currentValue, currentValueByAccount, lockedValueByAccount, blendedValueByAccount,
  );
  if (taCtx && nominalValueByAccount) {
    taCtx.slotTaf = buildSlotTaf(accounts, nominalValueByAccount, currentValueByAccount, taCtx.contribTaf);
  }

  // Blended-fund value (issue #40) is always tradeable as a whole. rollup counts
  // it in lockedValueByAccount so other callers see it as immovable; subtract it
  // back out here so the engine's free-capacity math sees the value as available. The 5/25 tolerance band + non-blended-
  // first attribution in Step 8.7 prevent gratuitous liquidation when the drift
  // doesn't actually demand it. pos.locked = true is the per-position escape
  // hatch for "don't touch this specific holding."
  const effectiveLocked: ValuesByAccount = {};
  for (const acct of accounts) {
    effectiveLocked[acct.id] = zeroByClass();
    for (const ac of ALL_ASSET_CLASSES) {
      const locked = lockedValueByAccount[acct.id][ac] ?? 0;
      const blended = blendedValueByAccount[acct.id][ac] ?? 0;
      effectiveLocked[acct.id][ac] = Math.max(0, locked - blended);
    }
  }

  for (const ticker of unmappedTickers) {
    flags.push({ kind: 'UNMAPPED_HOLDING', ticker });
  }

  // Every result path ends here. Holdings-lens per-account maps for display (issue
  // #78) are built from the nominal originals so their granularity matches what the
  // user holds; `trades` must already be nominal, so resolving them against the
  // original positions yields the post-trade holdings. With `surfaceCash`, idle and
  // deposited cash is surfaced as CASH so the breakdowns reconcile (#83/#84/#87),
  // and projected weights default to those cash-adjusted current weights.
  const finish = (r: {
    householdValue: number;
    currentWeights: ClassValues;
    projectedWeights?: ClassValues;
    currentValueByAccount: ValuesByAccount;
    trades: Trade[];
    flags: Flag[];
    surfaceCash: boolean;
    taxAdjusted?: RebalanceResult['taxAdjusted'];
  }): RebalanceResult => {
    const nativeValueByAccount = nativeAllocationByAccount(originalAccounts, originalPositions, classify, decompositions);
    const resolvedForDisplay = resolveTradeVehicles(r.trades, originalPositions, decompositions, classify, strategy.targets, strategy.minTradeUsd);
    const projectedNativeValueByAccount = projectedNativeAllocationByAccount(
      nativeValueByAccount, resolvedForDisplay, classify, decompositions,
    );
    const resultCurrentWeights = r.surfaceCash
      ? surfaceIdleCash(
          originalAccounts, idleCashByAccount, depositByAccount,
          nativeValueByAccount, projectedNativeValueByAccount,
          r.currentValueByAccount, resolvedForDisplay, r.currentWeights, r.householdValue,
        )
      : r.currentWeights;
    return buildResult({
      strategy,
      householdValue: r.householdValue,
      currentWeights: resultCurrentWeights,
      targetWeights: strategy.targets,
      projectedWeights: r.projectedWeights ?? resultCurrentWeights,
      currentValueByAccount: r.currentValueByAccount,
      nativeValueByAccount,
      projectedNativeValueByAccount,
      withdrawalByAccount,
      depositByAccount,
      trades: r.trades,
      flags: r.flags,
      taxAdjusted: r.taxAdjusted,
    });
  };

  if (householdValue === 0) {
    return finish({
      householdValue: 0,
      currentWeights: zeroByClass(),
      currentValueByAccount,
      trades: [],
      // Every path derives advisory flags through deriveAdvisoryFlags (#128), so an
      // early return can't silently skip a future flag (#114).
      flags: [...flags, ...deriveAdvisoryFlags({
        trades: [], accounts, originalPositions, classify, decompositions, avoidableSells: [],
      })],
      surfaceCash: false,
    });
  }

  // Step 1 — Current weights (locked positions/accounts still count in weights).
  const currentWeights = Object.fromEntries(
    ALL_ASSET_CLASSES.map(ac => [ac, currentValue[ac] / householdValue]),
  ) as ClassValues;

  // Step 2 — Tolerance check (Bogleheads 5/25 rule).
  // A class is within tolerance when drift is within the *tighter* of the two bands:
  //   absolute (toleranceAbs) or relative (toleranceRel × target).
  // For small targets the relative band fires first; for large targets the absolute band wins.
  //
  // Skipped entirely in drawdown mode: raising cash means we must sell down to the
  // reduced post-withdrawal targets, so no class may be frozen as "close enough."
  // With withinTolerance empty, every class participates in placement and the net
  // per account (= the negative newCash from Step 0a) is realized as sells.
  const withinTolerance = new Set<AssetClass>();
  if (!inDrawdown) {
    for (const ac of ALL_ASSET_CLASSES) {
      if (Math.abs(currentWeights[ac] - strategy.targets[ac]) <= effectiveTolerance(ac, strategy)) {
        withinTolerance.add(ac);
        flags.push({ kind: 'WITHIN_TOLERANCE', assetClass: ac });
      }
    }
  }

  // Idle and deposited cash the run could invest (#299). It sits outside every
  // class's currentValue, so the tolerance check above never sees it: a portfolio
  // whose holdings are all in band can still carry cash that must land somewhere
  // (Principle 5). Only unlocked accounts can deploy their cash.
  const deployableCash = accounts
    .filter(a => !a.locked)
    .reduce((s, a) => s + Math.max(0, a.newCash ?? 0), 0);

  if (
    withinTolerance.size === ALL_ASSET_CLASSES.length &&
    (deployableCash < strategy.minTradeUsd || deployableCash <= EPSILON)
  ) {
    // No trades, but idle/free cash still belongs in the breakdowns (issue #83).
    // With nothing to deploy (cash below the minimum trade), projected == before —
    // the cash stays visible as CASH.
    return finish({
      householdValue,
      currentWeights,
      currentValueByAccount,
      trades: [],
      flags: [...flags, ...deriveAdvisoryFlags({
        trades: [], accounts, originalPositions, classify, decompositions, avoidableSells: [],
      })],
      surfaceCash: true,
    });
  }

  // Step 3 — Target dollar values (based on full household value including locked).
  const targetValue = Object.fromEntries(
    ALL_ASSET_CLASSES.map(ac => [ac, strategy.targets[ac] * householdValue]),
  ) as ClassValues;

  // Step 4 — Compute free (tradeable) capacity per account.
  //
  // For each account slot (acct, ac), the "frozen" amount is:
  //   - locked account:         entire currentValueByAccount[acct][ac]  (no trading at all)
  //   - within-tolerance class: entire currentValueByAccount[acct][ac]  (class is fine, don't touch)
  //   - otherwise:              only the sum of individually-locked positions in this slot
  //
  // freeCapacity[acct] = accountValues[acct] − Σ_ac frozenAmount[acct][ac]
  //
  // This guarantees Σ_ac trade_delta[acct][ac] = freeCapacity[acct] − freeCapacity[acct] = 0
  // per account (excluding new-cash deployment), so trades are balance-preserving.

  const freeCapacity: Record<string, number> = {};
  // Per-slot unlocked current: the portion of currentValueByAccount that can be traded.
  const unlockedCurrent: ValuesByAccount = {};

  for (const acct of accounts) {
    unlockedCurrent[acct.id] = zeroByClass();

    if (acct.locked) {
      // Locked account: zero tradeable capacity; all positions frozen.
      freeCapacity[acct.id] = 0;
      // unlockedCurrent stays 0 — trades will be skipped anyway.
      continue;
    }

    let frozen = 0;
    for (const ac of ALL_ASSET_CLASSES) {
      const current = currentValueByAccount[acct.id][ac];
      if (withinTolerance.has(ac)) {
        // Entire class is frozen at current value — no trades wanted here.
        frozen += current;
        unlockedCurrent[acct.id][ac] = 0;
      } else {
        // Only individually-locked positions are frozen.
        const lockedPos = effectiveLocked[acct.id][ac];
        frozen += lockedPos;
        unlockedCurrent[acct.id][ac] = current - lockedPos;
      }
    }
    freeCapacity[acct.id] = Math.max(0, accountValues[acct.id] - frozen);
  }

  // Step 4b — Static bucket occupants (#199): per account, the frozen value the
  // loop above excluded from free capacity, itemized so a PLACEMENT_SPILLOVER
  // flag can say what fills the preferred bucket. Mirrors the freeze exactly:
  //   locked account → its whole balance; in-band class → its whole current value
  //   (any locked positions in it included, not double-listed); OOT class → its
  //   individually-locked value, labeled with the locked tickers that map to it.
  // Ticker labels are best-effort (classify + one hierarchy hop for the rollup
  // child-split / parent consolidation); dollars always come from the same maps
  // the capacity math used.
  const lockedPositionsByAccount: Record<string, Position[]> = {};
  for (const pos of positions) {
    if (pos.locked) (lockedPositionsByAccount[pos.accountId] ??= []).push(pos);
  }
  const tickerMapsToClass = (ticker: string, ac: AssetClass): boolean => {
    const decomp = decompositionFor(decompositions, ticker);
    const base = decomp ? (Object.keys(decomp) as AssetClass[]) : [classify(ticker)];
    return base.some(c => c !== null && (c === ac || PARENT_CLASS[c] === ac || PARENT_CLASS[ac] === c));
  };
  const staticOccupants: Record<string, SpilloverOccupant[]> = {};
  for (const acct of accounts) {
    const entries: SpilloverOccupant[] = [];
    if (acct.locked) {
      if (accountValues[acct.id] > EPSILON) {
        entries.push({ kind: 'LOCKED_ACCOUNT', accountId: acct.id, amountUsd: accountValues[acct.id] });
      }
    } else {
      for (const ac of ALL_ASSET_CLASSES) {
        if (withinTolerance.has(ac)) {
          const current = currentValueByAccount[acct.id][ac];
          if (current > EPSILON) entries.push({ kind: 'HELD_IN_BAND', assetClass: ac, amountUsd: current });
        } else {
          const lockedUsd = effectiveLocked[acct.id][ac];
          if (lockedUsd > EPSILON) {
            const tickers = [...new Set(
              (lockedPositionsByAccount[acct.id] ?? [])
                .filter(p => tickerMapsToClass(p.ticker, ac))
                .map(p => p.ticker),
            )];
            entries.push({ kind: 'LOCKED_POSITION', assetClass: ac, tickers, amountUsd: lockedUsd });
          }
        }
      }
    }
    staticOccupants[acct.id] = entries;
  }

  // Step 5 — Scale out-of-tolerance targets to exactly fill total free capacity.
  //
  // Sum of OOT target values ≠ total free capacity in general (tolerance offsets the
  // current values from their targets, and locked accounts remove capacity). Scaling
  // preserves relative proportions while ensuring the placed total equals the available
  // capacity, so net trade deltas balance to 0 per account.
  //
  // Immovable correction: positions in locked accounts and individually-locked positions
  // in non-locked accounts cannot be changed by any trade. Only (target − immovable)
  // needs to be supplied via trades; the rest is already on the books. Without this
  // subtraction, classes with locked-but-underweight positions are over-bought, causing
  // projectedWeights to exceed targets by exactly the immovable amount.

  const immovableByClass = zeroByClass();
  for (const acct of accounts) {
    for (const ac of ALL_ASSET_CLASSES) {
      if (withinTolerance.has(ac)) continue;
      immovableByClass[ac] += acct.locked
        ? (currentValueByAccount[acct.id]?.[ac] ?? 0)
        : (effectiveLocked[acct.id]?.[ac] ?? 0);
    }
  }

  const totalFreeCapacity = Object.values(freeCapacity).reduce((a, b) => a + b, 0);
  const totalOOTTarget = ALL_ASSET_CLASSES
    .filter(ac => !withinTolerance.has(ac))
    .reduce((s, ac) => s + Math.max(0, targetValue[ac] - immovableByClass[ac]), 0);

  const scale = totalOOTTarget > 0 ? totalFreeCapacity / totalOOTTarget : 0;
  const desiredOOT = (ac: AssetClass) => Math.max(0, targetValue[ac] - immovableByClass[ac]);

  // Per-class scale actually applied (also read by the PROJECTED_OFF_TARGET check).
  // A uniform `scale` is right when free capacity falls short (every OOT class gives
  // up proportionally). A *surplus* is different (#252): it is mostly the shortfall
  // of underweight in-band classes, frozen below target, and scaling it across every
  // OOT class pushes an overweight class further above target — with idle cash
  // (CASH, 0% target) as the only other OOT class, the overweight class absorbs all
  // of it. So a surplus is routed, in order, to:
  //   1. every OOT class at exactly its desired value (classScale 1) — an underweight
  //      OOT class absorbs the surplus only up to its target, never past it (#298);
  //   2. then underweight in-band classes, as buy-only top-ups capped at each one's
  //      shortfall (their frozen holdings are never sold) — `inBandBuys`;
  //   3. anything left over, scaled uniformly across all OOT classes.
  // Because Σ targets = 1, the surplus after tier 1 equals the in-band classes' net
  // shortfall, so tier 3 only sees rounding or a target set that misses 100%.
  // With no OOT target at all (every class in band, or only a 0%-target class out of
  // band) the whole free capacity is idle/new cash, and it goes to the in-band
  // top-ups (#299); tier 3 then has nothing to scale across.
  const classScale = Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, scale])) as ClassValues;
  const inBandBuys = zeroByClass();
  const surplus = totalFreeCapacity - totalOOTTarget;
  if (surplus > EPSILON) {
    const oot = ALL_ASSET_CLASSES.filter(ac => !withinTolerance.has(ac));
    let remaining = surplus;
    for (const ac of oot) classScale[ac] = 1;
    const shortfall = Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [
      ac,
      withinTolerance.has(ac) ? Math.max(0, targetValue[ac] - currentValue[ac]) : 0,
    ])) as ClassValues;
    const shortfallTotal = Object.values(shortfall).reduce((a, b) => a + b, 0);
    if (shortfallTotal > EPSILON) {
      const fill = Math.min(remaining, shortfallTotal);
      for (const ac of ALL_ASSET_CLASSES) inBandBuys[ac] = fill * (shortfall[ac] / shortfallTotal);
      remaining -= fill;
    }
    if (remaining > EPSILON && totalOOTTarget > 0) {
      for (const ac of oot) classScale[ac] = 1 + remaining / totalOOTTarget;
    }
  }

  const adjustedTarget = Object.fromEntries(
    ALL_ASSET_CLASSES.map(ac => [
      ac,
      withinTolerance.has(ac) ? inBandBuys[ac] : desiredOOT(ac) * classScale[ac],
    ]),
  ) as ClassValues;

  // Step 6 — Derive per-account effective allowed classes.
  //           Priority: allowedAssetClasses (explicit) > availableTickers (derived) > unrestricted.
  //           Only for non-locked accounts (locked accounts don't participate).
  //
  //           Restrictions are matched through the class hierarchy (#303): a list
  //           written at the parent level (the UI's default 401k list allows
  //           FIXED_INCOME, DEVELOPED_INTL) also allows that parent's children, so
  //           child-level targets can still land there, and an allowed child also
  //           allows its parent. Only one hop each way — allowing a child does not
  //           allow its siblings. A ticker on the fund menu contributes its class
  //           and, for a blended fund, every class in its decomposition.
  const nonLockedAccounts = accounts.filter(a => !a.locked);
  const withHierarchy = (classes: Iterable<AssetClass>): Set<AssetClass> => {
    const listed = [...classes];
    const out = new Set(listed);
    for (const ac of listed) {
      for (const child of childrenOf(ac)) out.add(child);
      const parent = PARENT_CLASS[ac];
      if (parent) out.add(parent);
    }
    return out;
  };
  const effectiveAllowed: Record<string, Set<AssetClass>> = {};
  for (const acct of nonLockedAccounts) {
    if (acct.allowedAssetClasses !== undefined) {
      effectiveAllowed[acct.id] = withHierarchy(acct.allowedAssetClasses);
    } else if (acct.availableTickers === undefined) {
      effectiveAllowed[acct.id] = new Set(ALL_ASSET_CLASSES);
    } else {
      const listed = new Set<AssetClass>();
      for (const ticker of acct.availableTickers) {
        const ac = classify(ticker);
        if (ac !== null) listed.add(ac);
        const decomp = decompositionFor(decompositions, ticker);
        if (decomp) {
          for (const [dac, w] of Object.entries(decomp) as [AssetClass, number][]) {
            if (w > 0) listed.add(dac);
          }
        }
      }
      effectiveAllowed[acct.id] = withHierarchy(listed);
    }
  }

  // Step 7 — Placement-aware location (runs only on non-locked accounts & OOT classes).
  const { targetLocation, placementFlags } = greedyPlace(
    nonLockedAccounts,
    freeCapacity,
    adjustedTarget,
    effectiveAllowed,
    strategy,
    { allAccounts: accounts, staticOccupants },
  );
  flags.push(...placementFlags);

  // Step 7.5 — Per-account net-zero enforcement.
  //
  // greedyPlace guarantees Σ_ac targetLocation[acct][ac] ≤ freeCapacity[acct], but when
  // NO_ELIGIBLE_ACCOUNT fires the unplaced dollars are never assigned to any account,
  // leaving some accounts with a gap (placed total < freeCapacity). Without correction
  // those accounts produce net-negative trades — selling assets with no intra-account buy
  // to absorb the proceeds, implying cash that must leave the account. For tax-advantaged
  // accounts (Roth, 401k) that cash can't simply be redeployed elsewhere.
  //
  // Fix: distribute the gap back proportionally to the account's own OOT unlocked
  // holdings. This tells step 8 "sell less of what you already own" rather than
  // generating an unmatched sell that would require an external cash transfer.
  for (const acct of nonLockedAccounts) {
    const placed = ALL_ASSET_CLASSES.reduce(
      (s, ac) => s + (targetLocation[acct.id][ac] ?? 0), 0,
    );
    const gap = freeCapacity[acct.id] - placed;
    if (gap < EPSILON) continue;

    const totalOOT = ALL_ASSET_CLASSES.reduce(
      (s, ac) => s + unlockedCurrent[acct.id][ac], 0,
    );
    if (totalOOT < EPSILON) continue;

    for (const ac of ALL_ASSET_CLASSES) {
      targetLocation[acct.id][ac] += gap * (unlockedCurrent[acct.id][ac] / totalOOT);
    }
  }

  // Step 7.7 — Tax-advantaged-first rebalancing (backlog #3 / issue #4).
  //
  // By default, exhaust rebalancing inside tax-advantaged accounts before any
  // taxable sale — redirectTaxableSells moves taxable equity sells into TA
  // accounts via balance-preserving swaps. Set strategy.preferTaxAdvantagedRebalance
  // = false to opt out.
  //
  // When the preference is OFF we run the redirect on a throwaway clone purely to
  // measure how much taxable selling it *would* have eliminated, then surface that
  // per (account, class) as TAXABLE_REBALANCE_AVOIDABLE — telling the user the
  // capital gains are avoidable if they re-enable the preference.
  const preferTA = strategy.preferTaxAdvantagedRebalance;
  const avoidableSells: { accountId: string; assetClass: AssetClass; amountUsd: number }[] = [];

  if (preferTA) {
    redirectTaxableSells(
      nonLockedAccounts, unlockedCurrent, targetLocation, effectiveAllowed, strategy,
    );
  } else {
    const clone: ValuesByAccount = {};
    for (const id of Object.keys(targetLocation)) clone[id] = { ...targetLocation[id] };
    redirectTaxableSells(
      nonLockedAccounts, unlockedCurrent, clone, effectiveAllowed, strategy,
    );
    for (const acct of nonLockedAccounts) {
      if (!isTaxableAccount(acct)) continue;
      for (const ac of ALL_ASSET_CLASSES) {
        const sellNow   = unlockedCurrent[acct.id][ac] - targetLocation[acct.id][ac];
        const sellAfter = unlockedCurrent[acct.id][ac] - clone[acct.id][ac];
        const reduction = sellNow - sellAfter;
        if (reduction > strategy.minTradeUsd) {
          avoidableSells.push({ accountId: acct.id, assetClass: ac, amountUsd: reduction });
        }
      }
    }
  }

  // Steps 8–8.6 — turn a placement into trades.
  //
  // Step 8 — Compute raw trades (before minTradeUsd filtering is balanced out).
  //   delta = placed[acct][ac] − unlockedCurrent[acct][ac]
  //   After step 7.5, Σ_ac placed[acct][ac] = freeCapacity[acct]
  //                                           = Σ_{OOT ac} unlockedCurrent[acct][ac] + newCash
  //   so the pre-filter net delta per account equals newCash.
  //
  // Step 8.5 — Post-filter per-account balance correction. minTradeUsd filtering
  //   can drop small trades on one side of the ledger without dropping the matching
  //   trade on the other, re-introducing a net imbalance. Re-align each account's
  //   net to its real newCash. See correctAccountNets (#126) for the algorithm.
  //
  // Step 8.6 — Trade-count minimization (backlog #16). See minimizeTrades.
  const fundSlots = blendedSlots(nonLockedAccounts, positions, decompositions, strategy);
  const planTrades = (placed: ValuesByAccount): Trade[] => {
    const planned: Trade[] = [];
    for (const acct of nonLockedAccounts) {
      const inTaxable = isTaxableAccount(acct);
      for (const ac of ALL_ASSET_CLASSES) {
        // In-band classes trade only as #252 buy-only top-ups (unlockedCurrent is 0
        // for them, so the delta below can only be a buy).
        if (withinTolerance.has(ac) && inBandBuys[ac] <= EPSILON) continue;
        const current = unlockedCurrent[acct.id][ac];
        const target  = placed[acct.id]?.[ac] ?? 0;
        const delta   = target - current;
        if (Math.abs(delta) < strategy.minTradeUsd) continue;
        planned.push({ accountId: acct.id, assetClass: ac, deltaUsd: delta, inTaxableAccount: inTaxable });
      }
    }
    correctAccountNets(planned, nonLockedAccounts, acct => acct.newCash ?? 0, strategy.minTradeUsd);
    minimizeTrades(planned, currentValue, householdValue, strategy);
    // Step 8.65 — sell a slot out rather than leave less than minTradeUsd in it (#416).
    sweepSlivers(planned, nonLockedAccounts, unlockedCurrent, strategy.minTradeUsd, fundSlots);
    return planned;
  };

  // Step 7.8 — Unwind swaps that only move classes between accounts for no
  // placement gain (#408, Goal 10). See unwindNeutralSwaps.
  //
  // The unwound plan has the same allocation, but steps 8–8.6 round and drop
  // trades differently for a different trade list. Goal 10 is the lowest
  // priority, so the unwound plan is used only when its trades are strictly
  // fewer dollars AND no worse on what ranks above it: no class further outside
  // its target band, and no more sold in taxable accounts.
  let trades = planTrades(targetLocation);
  {
    const unwound: ValuesByAccount = {};
    for (const id of Object.keys(targetLocation)) unwound[id] = { ...targetLocation[id] };
    const unwoundFlags = [...flags];
    unwindNeutralSwaps(
      nonLockedAccounts, unlockedCurrent, unwound, effectiveAllowed, strategy, unwoundFlags,
    );
    const candidate = planTrades(unwound);

    const turnover = (ts: Trade[]) => ts.reduce((s, t) => s + Math.abs(t.deltaUsd), 0);
    const taxableSold = (ts: Trade[]) =>
      ts.reduce((s, t) => s + (t.inTaxableAccount && t.deltaUsd < 0 ? -t.deltaUsd : 0), 0);
    // Dollars by which classes sit outside their target band after the trades.
    const outOfBand = (ts: Trade[]) => {
      const proj: ClassValues = { ...currentValue };
      for (const t of ts) proj[t.assetClass] += t.deltaUsd;
      return ALL_ASSET_CLASSES.reduce((s, ac) => s + Math.max(
        0,
        Math.abs(proj[ac] - strategy.targets[ac] * householdValue) - targetTolerance(ac, strategy) * householdValue,
      ), 0);
    };
    const CENT = 0.01;
    if (
      turnover(candidate) < turnover(trades) - CENT &&
      outOfBand(candidate) <= outOfBand(trades) + CENT &&
      taxableSold(candidate) <= taxableSold(trades) + CENT
    ) {
      trades = candidate;
      flags.length = 0;
      flags.push(...unwoundFlags);
    }
  }

  // Step 8.7 — Composite-sell synthesis for blended funds (issue #40): a blended
  // fund sells proportionally across its sub-classes. See synthesizeBlendedFundSells.
  flags.push(...synthesizeBlendedFundSells(
    accounts, positions, decompositions, trades,
    unlockedCurrent, effectiveAllowed, strategy,
  ));

  // Step 8.8 — Composite-buy substitution for blended funds (issue #49): one buy of
  // a held blended fund replaces several per-class buys. Runs after 8.6 (so
  // minimization can't drop a lone composite leg) and after 8.7 (funds sold this
  // run are not buy candidates). See synthesizeCompositeBuys.
  flags.push(...synthesizeCompositeBuys(
    accounts, positions, decompositions, trades,
    currentValue, householdValue, strategy,
  ));

  // ── Tax-adjustment trade conversion (issue #7) ────────────────────────────
  //
  // Engine ran in TA dollars when enabled. Convert each trade delta to nominal
  // (what the user will execute at the broker) using the per-(account, direction)
  // factor from taCtx. After conversion, per-account nominal sums can diverge
  // from the user's real newCash because high-gain taxable sells produce more
  // nominal cash than their TA-target value would suggest. Re-run the balance
  // correction in nominal terms to absorb the residual, mirroring Step 8.5.
  let taProjectedWeights: ClassValues | null = null;
  // TA-space trades, kept for the #297 drift self-check (targets are TA weights).
  let taTrades: Trade[] | null = null;
  if (taEnabled && taCtx) {
    taTrades = trades.map(t => ({ ...t }));
    // Capture TA projected weights BEFORE conversion (the engine's own currentValue
    // is in TA space; trades are still in TA at this point).
    const taProjVal: ClassValues = { ...currentValue };
    for (const t of trades) taProjVal[t.assetClass] += t.deltaUsd;
    taProjectedWeights = Object.fromEntries(
      ALL_ASSET_CLASSES.map(ac => [ac, householdValue > 0 ? taProjVal[ac] / householdValue : 0]),
    ) as ClassValues;

    // Convert TA→nominal in place.
    for (let i = 0; i < trades.length; i++) trades[i] = convertTradeToNominal(trades[i], taCtx);
    for (let i = 0; i < avoidableSells.length; i++) {
      const a = avoidableSells[i];
      const f = taCtx.slotTaf[a.accountId][a.assetClass];
      if (f > EPSILON) avoidableSells[i] = { ...a, amountUsd: a.amountUsd / f };
    }

    // Nominal balance correction (mirror of Step 8.5) — same algorithm, but the
    // expected net is the account's *original* newCash (pre-TA-scaling), since trades
    // are now back in nominal dollars. See correctAccountNets (#126).
    correctAccountNets(
      trades,
      nonLockedAccounts,
      acct => originalNewCash[acct.id] ?? 0,
      strategy.minTradeUsd,
    );
  }

  // Trade-derived advisory flags (#128): TAXABLE_SALE, 529 rebalance-limit,
  // WASH_SALE_RISK, and TAXABLE_REBALANCE_AVOIDABLE. Every result path derives them
  // through deriveAdvisoryFlags so none can be skipped on one path (#114).
  // Wash-sale gain detection reads originalPositions (nominal basis); the trade list
  // here is the final corrected/nominal one.
  flags.push(...deriveAdvisoryFlags({
    trades, accounts, originalPositions, classify, decompositions, avoidableSells,
  }));

  // Step 10 — Projected weights after trades.
  //
  // In TA mode the engine's currentValue / householdValue are already in TA
  // dollars and taProjectedWeights was captured BEFORE trade conversion. The
  // result's nominal projectedWeights are computed from the nominal snapshot
  // (taken upstream from original positions) plus the converted nominal trades.
  let nominalProjectedWeights: ClassValues;
  let taCurrentWeights: ClassValues | null = null;
  if (taEnabled && nominalCurrentValue && nominalHouseholdValue !== null) {
    const projVal = { ...nominalCurrentValue };
    for (const t of trades) projVal[t.assetClass] += t.deltaUsd;
    nominalProjectedWeights = nominalHouseholdValue > 0
      ? Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, projVal[ac] / nominalHouseholdValue])) as ClassValues
      : zeroByClass();
    // The engine ran in TA, so these are TA weights. Like the nominal weights
    // (surfaceIdleCash), they report idle and deposited cash under CASH, at the
    // after-tax value the engine gave it: the account's contribution factor, as in
    // buildTaxAdjustContext. Without it the weights fall short of 1 by the cash,
    // which the TA householdValue already counts (#382).
    let taCash = 0;
    for (const a of originalAccounts) {
      const cash = Math.max(0, idleCashByAccount[a.id] ?? 0) + Math.max(0, depositByAccount[a.id] ?? 0);
      taCash += cash * (taCtx?.contribTaf[a.id] ?? 1);
    }
    taCurrentWeights = taCash > EPSILON && householdValue > 0
      ? { ...currentWeights, CASH: currentWeights.CASH + taCash / householdValue }
      : currentWeights;
  } else {
    const projVal = { ...currentValue };
    for (const t of trades) projVal[t.assetClass] += t.deltaUsd;
    nominalProjectedWeights = Object.fromEntries(
      ALL_ASSET_CLASSES.map(ac => [ac, projVal[ac] / householdValue]),
    ) as ClassValues;
  }

  // Step 11 — Post-trade accuracy validation (5/25 rule, per-class).
  //
  // For every class that was out-of-tolerance before trades, check that the
  // projected weight now falls within the effective per-class tolerance of the
  // *reachable* target. If it doesn't, a hard constraint prevented the engine
  // from reaching it:
  //   • NO_ELIGIBLE_ACCOUNT — no account can hold this class
  //   • Locked positions exceed the class target — cannot reduce below the lock
  //   • minTradeUsd suppressed the needed trade — threshold is too large
  //
  // The reachable target is the scaled resting point that Step 5 actually sizes
  // toward — NOT the nominal target. When within-tolerance classes are frozen
  // (Principle 5), the engine distributes the remaining free capacity across
  // out-of-tolerance classes in proportion to their targets (Step 5), so a
  // fully-placeable class settles at target × scale, not the nominal target.
  // Comparing against the nominal target would spuriously flag a class whose only
  // "drift" is this expected freeze artifact — e.g. the sole OOT class can't be
  // rebalanced because the offsetting classes it would trade against are all within
  // tolerance and untouchable. That is not a hard constraint, so it must not raise
  // the "target not reachable" banner (issue #57).
  //
  // A class carrying immovable (locked) value below its target rests at
  // immovable + (target − immovable) × scale instead (#117); a class locked *above*
  // target keeps the target × scale baseline so its un-reducible overage still
  // flags. See the per-regime derivation at the reachableValue computation below.
  //
  // A deviation only flags when it is BOTH out of band AND large enough to act on:
  //   1. |projected − reachableTarget| exceeds the per-class 5/25 effective band, and
  //   2. correcting it would take a trade of at least `minTradeUsd`.
  // The second gate reuses the user's own "ignore trades below" threshold to ignore
  // small absolute deviations. A class targeted at 0% makes the relative band collapse
  // to 0.25 × 0 = 0, so any residual the engine can't trade away — a sub-minTradeUsd
  // sweep, float noise, a tiny locked sliver — would otherwise flag even though the
  // engine correctly drove the class toward zero (issue #57). Since the user has opted
  // out of trades that small, a residual below the threshold is expected, not a hard
  // constraint, so it raises no banner. Deviations at or above the threshold that the
  // engine still couldn't close (no eligible account, a locked position above target,
  // or a minTradeUsd set large enough to block a genuinely material trade) do flag.
  //
  // Emits PROJECTED_OFF_TARGET so the UI can surface genuine constraints visibly
  // rather than leaving the user to notice the "After trades" column is still off.
  // In TA mode the check operates on TA projected weights vs targets (targets
  // are interpreted as TA weights when tax adjustment is enabled); `scale` and
  // `householdValue` are in the same space, so target × scale and the dollar
  // conversion stay consistent with the trades' minTradeUsd filter.
  //
  // This diagnostic uses effectiveTolerance (the trigger band), not the tighter
  // target band from step 8.6 (issue #42): it flags only genuine hard constraints
  // that left a class outside the band the user cares about acting on. The target
  // band is an internal "aim closer" goal, not a banner-worthy failure threshold.
  const checkProjected = (taEnabled && taProjectedWeights) ? taProjectedWeights : nominalProjectedWeights;
  // #301: an in-band class is normally untouched, so it can't have moved — unless
  // Step 8.7 over-sold it through a blended fund with no buy-back. Check those
  // against their nominal target too.
  const overSoldInBand = new Set(
    flags.filter(f => f.kind === 'BLENDED_FUND_OVERSELL')
      .map(f => (f as Extract<Flag, { kind: 'BLENDED_FUND_OVERSELL' }>).assetClass)
      .filter(ac => withinTolerance.has(ac)),
  );
  for (const ac of overSoldInBand) {
    const deviation = Math.abs(checkProjected[ac] - strategy.targets[ac]);
    if (deviation > effectiveTolerance(ac, strategy) && deviation * householdValue >= strategy.minTradeUsd) {
      flags.push({
        kind: 'PROJECTED_OFF_TARGET', assetClass: ac,
        projectedWeight: checkProjected[ac], targetWeight: strategy.targets[ac],
      });
    }
  }
  for (const ac of ALL_ASSET_CLASSES) {
    if (withinTolerance.has(ac)) continue;
    // #117: reachable dollar resting point. Two regimes, split on whether the
    // immovable (locked) value in this class sits below or above its target:
    //
    //   • Underweight lock (immovable ≤ target): the locked value is stranded BELOW
    //     target and the engine can only top up the movable remainder. Step 5 sizes
    //     that remainder as (target − immovable) × scale, so the class rests at
    //     immovable + (target − immovable) × scale. A plain target × scale baseline
    //     would be off by immovable × (1 − scale) and flag a class whose only
    //     "drift" is a low lock plus the frozen-class scale shortfall.
    //
    //   • Overweight lock (immovable > target): the locked value already EXCEEDS
    //     target and cannot be reduced. Here the reachable target stays the scaled
    //     nominal target (target × scale) — deliberately NO credit for the stuck
    //     overage, so the "can't reduce below the lock" miss still flags, including
    //     locked cash above a 0% target (#57), which crediting the lock would silence.
    //
    // Divide by householdValue to a weight — both are in the same (possibly TA-scaled)
    // space as checkProjected.
    const reachableValue = immovableByClass[ac] <= targetValue[ac]
      ? immovableByClass[ac] + (targetValue[ac] - immovableByClass[ac]) * classScale[ac]
      : targetValue[ac] * classScale[ac];
    const reachableTarget = householdValue > 0 ? reachableValue / householdValue : 0;
    const deviation = Math.abs(checkProjected[ac] - reachableTarget);
    const outOfBand = deviation > effectiveTolerance(ac, strategy);
    const actionable = deviation * householdValue >= strategy.minTradeUsd;
    if (outOfBand && actionable) {
      flags.push({
        kind: 'PROJECTED_OFF_TARGET',
        assetClass: ac,
        projectedWeight: checkProjected[ac],
        targetWeight: strategy.targets[ac],
      });
    }
  }

  // Step 12 — End-of-run self-checks (#297). A safety net over the final plan:
  // every unlocked account nets to its cash flow (Principle 3; nominal in TA mode,
  // where the user's real newCash is what must balance), and the plan leaves the
  // household no further from target than it is now (in the engine's own space —
  // TA weights when tax adjustment is on). A failure becomes a blocking
  // ENGINE_CHECK_FAILED flag, never an exception.
  flags.push(...checkAccountNets(
    trades,
    nonLockedAccounts.map(a => ({
      accountId: a.id,
      expectedNetUsd: taEnabled ? (originalNewCash[a.id] ?? 0) : (a.newCash ?? 0),
    })),
  ));
  flags.push(...checkDriftNotWorse(
    currentValue, taTrades ?? trades, householdValue, strategy.targets, strategy.minTradeUsd,
  ));

  // Compose nominal currentWeights and currentValueByAccount for the result API.
  let nominalCurrentWeights = currentWeights;
  let resultCurrentValueByAccount = currentValueByAccount;
  let resultHouseholdValue = householdValue;
  if (taEnabled && nominalCurrentValue && nominalHouseholdValue !== null) {
    nominalCurrentWeights = nominalHouseholdValue > 0
      ? Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, nominalCurrentValue[ac] / nominalHouseholdValue])) as ClassValues
      : zeroByClass();
    resultHouseholdValue = nominalHouseholdValue;
    // Re-roll currentValueByAccount from original (unscaled) positions so the
    // per-account/per-class slot values displayed in the UI are nominal.
    const nomRoll = rollup(originalAccounts, originalPositions, classify, decompositions);
    resultCurrentValueByAccount = nomRoll.currentValueByAccount;
  }

  return finish({
    householdValue: resultHouseholdValue,
    currentWeights: nominalCurrentWeights,
    projectedWeights: nominalProjectedWeights,
    currentValueByAccount: resultCurrentValueByAccount,
    trades,
    flags,
    surfaceCash: true,
    taxAdjusted: taEnabled && taCurrentWeights && taProjectedWeights ? {
      householdValue: householdValue, // engine's householdValue is in TA dollars
      currentWeights: taCurrentWeights,
      projectedWeights: taProjectedWeights,
    } : undefined,
  });
}
