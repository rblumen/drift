import type { AssetClass, FundDecomposition, Position, ResolvedTrade, Trade } from './types.js';
import type { ClassifyFn } from './classify.js';
import { classGroup, PARENT_CLASS, isChildClass, synthesizeImplicitDecompositions, normalizeDecompositions } from './hierarchy.js';
import { decompositionFor } from './utils.js';

/** Below this a dollar amount is rounding noise, not an order. */
const DUST_USD = 0.005;

// Returns every asset class a ticker can satisfy a trade for, accounting for the
// hierarchy and explicit decompositions. A ticker covers its whole class *family*:
//   • the class itself (a FIXED_INCOME fund like BND satisfies a FIXED_INCOME trade);
//   • its children (a parent-class fund like VTI → US_TOTAL_MARKET satisfies the
//     US_LARGE/MID/SMALL_CAP sub-class trades, which then merge back to VTI);
//   • its parent (a child-class fund like MUNY → MUNI_BOND satisfies a parent-level
//     FIXED_INCOME trade when the sleeve is held at the parent level).
// Covering both directions lets a class be traded whether the user holds the broad
// parent fund or a specific sub-class fund. Blended funds (issue #40) expand via
// their decomposition instead — same merge path.
function coveredClasses(
  ticker: string,
  classify: ClassifyFn,
  decompositions: Record<string, FundDecomposition>,
): AssetClass[] {
  const fam = new Set<AssetClass>();
  // A class is covered along with its whole family: itself, its children, and its
  // parent — so a broad fund satisfies its sub-class trades and a sub-class fund
  // satisfies a parent-level trade, in either direction.
  const addFamily = (ac: AssetClass) => {
    fam.add(ac);
    for (const child of classGroup(ac)?.children ?? []) fam.add(child);
    const parent = PARENT_CLASS[ac];
    if (parent) fam.add(parent);
  };
  const decomp = decompositionFor(decompositions, ticker);
  if (decomp) {
    // Expand each decomposed class through the hierarchy — a blended fund covers
    // the families of every sleeve it holds. This keeps an implicit total-market
    // decomposition ({ US_TOTAL_MARKET: 1 }, issue #215) covering the cap children
    // exactly as the raw classify path did, so multi-sleeve trades still merge.
    for (const ac of Object.keys(decomp) as AssetClass[]) addFamily(ac);
    return [...fam];
  }
  const ac = classify(ticker);
  if (ac === null) return [];
  addFamily(ac);
  return [...fam];
}

// Annotates each Trade with the specific ticker to execute it against, where
// the account's current holdings make that unambiguous. Trades for multiple
// asset classes that all trace to a single blended fund are merged into one
// ResolvedTrade so the user is directed to trade the actual held fund rather
// than phantom sub-class slices.
//
// A trade is left without a ticker when:
//   - No position in the account covers the class (greenfield buy — user picks fund).
//   - Multiple positions in the account cover the class (ambiguous — user decides).
//     The trade then lists them in candidateTickers, so the row can read "X or Y"
//     instead of naming only the class (#397). A more specific strategy (child
//     targets) produces child-level trades, which resolve to one ticker each.
//     Exception (#228): for a sub-class trade, if exactly one unlocked, non-blended
//     holding is classified as the trade's exact class, it wins over funds that
//     only cover the class via the hierarchy.
//
// An ambiguous sell is also checked against what each holding has (#407): see the
// coverage cases below. minTradeUsd is the slack for "it takes all they have".
//
// strategyTargets — when provided, gates greenfield-buy promotion: child-class
// buys are only collapsed to the parent when the strategy targets the parent
// (all child weights are 0). When the strategy has individual child targets
// (e.g. CRYPTO: 1.5%, PRECIOUS_METALS: 1%), trades stay at child level so the
// trade list matches the granularity of the projected-weights pie chart.
export function resolveTradeVehicles(
  trades: Trade[],
  positions: Position[],
  decompositions: Record<string, FundDecomposition>,
  classify: ClassifyFn,
  strategyTargets?: Partial<Record<AssetClass, number>>,
  minTradeUsd: number = 0,
): ResolvedTrade[] {
  // Issue #215 — mirror rebalance()'s implicit decompositions so a held broad fund
  // (e.g. SWTSX → US_TOTAL_MARKET) is recognized as a blended fund here too: its
  // sleeve trades merge into one fund-level ResolvedTrade labeled by the fund's own
  // class rather than a single sub-class. Explicit decompositions win; no-ops for
  // portfolios without parent-classified funds. Idempotent when the caller already
  // passed an augmented map (rebalance()'s internal call).
  // Weights normalized to sum to 1, as in rebalance() (#321).
  decompositions = synthesizeImplicitDecompositions(positions, normalizeDecompositions(decompositions), classify);

  const resolved: ResolvedTrade[] = [];

  // Group trades by account.
  const byAccount = new Map<string, Trade[]>();
  for (const t of trades) {
    if (!byAccount.has(t.accountId)) byAccount.set(t.accountId, []);
    byAccount.get(t.accountId)!.push(t);
  }

  for (const [accountId, accountTrades] of byAccount) {
    // For each unique ticker in this account, compute which classes it covers.
    const tickerCoverage = new Map<string, AssetClass[]>();
    // Tickers with at least one unlocked position in this account. A ticker held
    // only as locked positions must not win the #228 exact-class preference —
    // locked positions are frozen (Goal 1).
    const tradeable = new Set(
      positions.filter(p => p.accountId === accountId && !p.locked).map(p => p.ticker),
    );
    // Unlocked value held per ticker, to list candidates largest first.
    const held = new Map<string, number>();
    for (const p of positions) {
      if (p.accountId !== accountId || p.locked) continue;
      held.set(p.ticker, (held.get(p.ticker) ?? 0) + p.marketValue);
    }
    const seen = new Set<string>();
    for (const pos of positions) {
      if (pos.accountId !== accountId || seen.has(pos.ticker)) continue;
      seen.add(pos.ticker);
      const classes = coveredClasses(pos.ticker, classify, decompositions);
      if (classes.length > 0) tickerCoverage.set(pos.ticker, classes);
    }

    // Reverse map: assetClass → tickers that cover it in this account.
    const classTickers = new Map<AssetClass, string[]>();
    for (const [ticker, classes] of tickerCoverage) {
      for (const ac of classes) {
        if (!classTickers.has(ac)) classTickers.set(ac, []);
        classTickers.get(ac)!.push(ticker);
      }
    }

    // Assign each trade to a ticker, or mark it unresolvable.
    const tickerTrades = new Map<string, Trade[]>();
    const unresolvable: Unresolved[] = [];
    const ambiguousSells: Array<{ trade: Trade; candidates: string[] }> = [];

    for (const trade of accountTrades) {
      // Honor blended-fund routing hints (#40). forceTicker pins the trade to a
      // specific ticker (used for sub-class sells that must execute via a
      // specific blended fund). excludeTickers strips candidates (used on the
      // buy-back side so compensation doesn't loop back to the blended fund).
      if (trade.forceTicker) {
        const t = trade.forceTicker;
        if (!tickerTrades.has(t)) tickerTrades.set(t, []);
        tickerTrades.get(t)!.push(trade);
        continue;
      }
      let tickers = classTickers.get(trade.assetClass) ?? [];
      if (trade.excludeTickers && trade.excludeTickers.length > 0) {
        const ex = new Set(trade.excludeTickers);
        tickers = tickers.filter(t => !ex.has(t));
      }
      // Issue #228 — a parent-class fund (SCHB → US_TOTAL_MARKET) covers its cap
      // children only via the hierarchy, and buying/selling it moves every sleeve
      // at once (#215). When a direct holding of the trade's exact sub-class is
      // also present (VO for a US_MID_CAP sell), that holding is the only
      // executable vehicle — prefer it rather than dropping the ticker as ambiguous.
      // Limited to:
      //   • sub-class trades — a parent-level trade (FIXED_INCOME with BND + MUNY)
      //     is a genuine choice between sleeves, e.g. munis in taxable;
      //   • non-blended, unlocked candidates — a blended fund (explicit or #215
      //     implicit) moves other sleeves too, and a locked position is frozen.
      if (tickers.length > 1 && isChildClass(trade.assetClass)) {
        const exact = tickers.filter(t =>
          classify(t) === trade.assetClass &&
          !decompositionFor(decompositions, t) &&
          tradeable.has(t),
        );
        if (exact.length === 1) tickers = exact;
      }
      if (tickers.length === 1) {
        if (!tickerTrades.has(tickers[0])) tickerTrades.set(tickers[0], []);
        tickerTrades.get(tickers[0])!.push(trade);
      } else {
        // Zero (no holding covers it) or >1 (ambiguous) — emit without ticker.
        // When several holdings could carry it, name them: the strategy does not
        // say which, so each is a valid choice and the user picks (#397).
        const candidates = candidateTickers(tickers, tradeable, decompositions, held);
        if (candidates.length === 0) unresolvable.push(trade);
        // A sell is limited by what each holding has: decided below, once every
        // other trade has claimed its ticker (#407).
        else if (trade.deltaUsd < 0) ambiguousSells.push({ trade, candidates });
        else unresolvable.push({ ...trade, candidateTickers: candidates });
      }
    }

    // What each candidate can still supply: its unlocked value, less any sell
    // already routed to it in this account.
    const left = new Map(held);
    for (const [ticker, group] of tickerTrades) {
      const sold = group.reduce((sum, t) => sum + Math.min(0, t.deltaUsd), 0);
      left.set(ticker, Math.max(0, (left.get(ticker) ?? 0) + sold));
    }
    const route = (ticker: string, trade: Trade, deltaUsd: number) => {
      if (!tickerTrades.has(ticker)) tickerTrades.set(ticker, []);
      tickerTrades.get(ticker)!.push({ ...trade, deltaUsd });
      left.set(ticker, Math.max(0, (left.get(ticker) ?? 0) + deltaUsd));
    };
    // "X or Y" is only true when either holding alone covers the sell (#407):
    //   • every candidate covers it        → any one of them ("X or Y");
    //   • only some do                     → those ones (a lone one is simply named);
    //   • none does, but together they do  → two or more, in any mix ("X and/or Y");
    //   • it takes all they have (within the slack) → no choice: one row per holding.
    const slack = Math.max(minTradeUsd, DUST_USD);
    for (const { trade, candidates } of ambiguousSells) {
      // The check needs holdings whose whole value is in the trade's class: the
      // class itself or one of its sub-classes. A blended fund, or a broad fund
      // that covers the class only through its parent, moves other sleeves too,
      // so its value says nothing about how much of this class it can supply:
      // leave the choice open.
      const wholeValueInClass = (t: string): boolean => {
        const decomp = decompositionFor(decompositions, t);
        if (decomp && Object.values(decomp).filter(w => w > 0).length > 1) return false;
        const own = classify(t);
        return own === trade.assetClass || (own !== null && PARENT_CLASS[own] === trade.assetClass);
      };
      if (!candidates.every(wholeValueInClass)) {
        unresolvable.push({ ...trade, candidateTickers: candidates });
        continue;
      }
      const need = -trade.deltaUsd;
      const funded = candidates.filter(t => (left.get(t) ?? 0) > DUST_USD);
      const total = funded.reduce((sum, t) => sum + left.get(t)!, 0);
      const covering = funded.filter(t => left.get(t)! >= need - DUST_USD);
      if (covering.length === 1) {
        route(covering[0], trade, trade.deltaUsd);
      } else if (covering.length > 1) {
        unresolvable.push({ ...trade, candidateTickers: covering });
      } else if (funded.length > 1 && need >= total - slack) {
        // Sell them out. Anything the plan asks beyond what they hold stays a
        // ticker-less remainder (a blended or locked holding carries the rest).
        const share = Math.min(1, need / total);
        const pieces = funded.map(t => [t, left.get(t)! * share] as const);
        for (const [t, piece] of pieces) route(t, trade, -piece);
        const placed = pieces.reduce((sum, [, piece]) => sum + piece, 0);
        if (need - placed > DUST_USD) unresolvable.push({ ...trade, deltaUsd: -(need - placed) });
      } else if (funded.length > 1) {
        unresolvable.push({ ...trade, candidateTickers: funded, candidateMode: 'combine' });
      } else {
        // One funded candidate that can't cover it alone, or none: name what there is.
        unresolvable.push({ ...trade, candidateTickers: funded.length > 0 ? funded : candidates });
      }
    }

    // Emit: single-class funds pass through with a ticker; blended funds are merged.
    for (const [ticker, group] of tickerTrades) {
      if (group.length === 1) {
        resolved.push({ ...group[0], ticker });
      } else {
        // Multiple asset-class trades all trace to the same blended fund.
        // Use the ticker's own raw classification as the representative assetClass
        // (e.g. US_TOTAL_MARKET for VTI/FSKAX) so the merged trade is self-describing.
        const rawClass = classify(ticker) ?? group[0].assetClass;
        resolved.push({
          accountId,
          assetClass: rawClass,
          ticker,
          deltaUsd: group.reduce((s, t) => s + t.deltaUsd, 0),
          inTaxableAccount: group[0].inTaxableAccount,
          mergedFrom: group.map(t => ({ assetClass: t.assetClass, deltaUsd: t.deltaUsd })),
        });
      }
    }

    // Greenfield buy promotion: when ALL sibling child-class buys under a common
    // parent are unresolved in this account AND the strategy targets the class at
    // the parent level (no individual child targets), collapse them into one
    // parent-level unresolved buy.
    //
    // Mixed case (some siblings resolved, some not): leave as leaf-level trades —
    // the user has existing sub-class funds and there is no unambiguous parent ticker
    // to route the unresolved portion to.
    //
    // Child-targeted case (strategy has CRYPTO: X%, PRECIOUS_METALS: Y%): leave as
    // leaf-level trades so the trade list matches the granularity of the pie chart.
    const promoted = promoteGreenfieldBuys(unresolvable, strategyTargets);
    for (const t of promoted) resolved.push({ ...t });
  }

  return resolved;
}

type Unresolved = Trade & Pick<ResolvedTrade, 'candidateTickers' | 'candidateMode'>;

// The holdings a ticker-less trade could be placed in, largest first: unlocked
// (a locked position is frozen), and single-class when any single-class holding
// qualifies (trading a blended fund moves its other sleeves too).
function candidateTickers(
  tickers: string[],
  tradeable: Set<string>,
  decompositions: Record<string, FundDecomposition>,
  held: Map<string, number>,
): string[] {
  const unlocked = tickers.filter(t => tradeable.has(t));
  const plain = unlocked.filter(t => !decompositionFor(decompositions, t));
  return (plain.length > 0 ? plain : unlocked)
    .sort((a, b) => (held.get(b) ?? 0) - (held.get(a) ?? 0));
}

function promoteGreenfieldBuys(
  unresolvable: Unresolved[],
  strategyTargets?: Partial<Record<AssetClass, number>>,
): Unresolved[] {
  // Only consider buy trades (deltaUsd > 0) for promotion.
  const buys = unresolvable.filter(t => t.deltaUsd > 0);
  const nonBuys = unresolvable.filter(t => t.deltaUsd <= 0);

  // Group buys by parent class.
  const byParent = new Map<AssetClass, Unresolved[]>();
  const noParent: Unresolved[] = [];
  for (const t of buys) {
    const parent = PARENT_CLASS[t.assetClass];
    if (parent) {
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent)!.push(t);
    } else {
      noParent.push(t);
    }
  }

  const result: Unresolved[] = [...nonBuys, ...noParent];
  for (const [parent, group] of byParent) {
    const siblings = classGroup(parent)!.children;
    // Promote only when (a) ALL siblings are unresolved — the user has no
    // sub-class holdings — AND (b) the strategy targets the parent class, not
    // the children individually. When child-level targets are set (e.g.
    // CRYPTO: 1.5%, PRECIOUS_METALS: 1%), trades must stay at child granularity
    // so the trade list matches the projected-weights pie chart.
    const childrenHaveTargets = strategyTargets != null &&
      siblings.some(c => (strategyTargets[c] ?? 0) > 0);
    if (group.length === siblings.length && !childrenHaveTargets) {
      // All siblings unresolved + parent-level targeting — promote.
      const candidates = [...new Set(group.flatMap(t => t.candidateTickers ?? []))];
      result.push({
        ...group[0],
        assetClass: parent,
        deltaUsd: group.reduce((s, t) => s + t.deltaUsd, 0),
        forceTicker: undefined,
        excludeTickers: undefined,
        candidateTickers: candidates.length > 0 ? candidates : undefined,
      });
    } else {
      // Partial coverage OR child-level targets set — leave as individual leaf trades.
      result.push(...group);
    }
  }
  return result;
}
