// Shared builders for engine tests. Imported only from *.test.ts files — never
// from app code — so it is not part of the production bundle. Synthetic data only.

import type { AssetClass, Flag, PlacementTarget, Position, Strategy } from './types';
import { DEFAULT_STRATEGY } from './strategy';
import type { rebalance } from './rebalance';

type Trades = ReturnType<typeof rebalance>['trades'];

/** Complete targets map from a partial one (0 for omitted classes). */
export function targets(partial: Partial<Record<AssetClass, number>>): Record<AssetClass, number> {
  const base = Object.fromEntries(
    (Object.keys(DEFAULT_STRATEGY.targets) as AssetClass[]).map(ac => [ac, 0]),
  ) as Record<AssetClass, number>;
  return { ...base, ...partial };
}

/**
 * Complete Strategy: DEFAULT_STRATEGY (so later-added fields are picked up) with
 * the given targets, zero tolerance and zero minTrade, then `over` applied last.
 */
export function strat(
  partial: Partial<Record<AssetClass, number>>,
  over: Partial<Strategy> = {},
): Strategy {
  return { ...DEFAULT_STRATEGY, targets: targets(partial), toleranceAbs: 0, minTradeUsd: 0, ...over };
}

/**
 * Like `strat`, but also merges placement-preference overrides onto the default
 * placement. `toleranceAbs` defaults to 0 (zero tolerance, zero minTrade).
 */
export function stratWithPlacement(
  partial: Partial<Record<AssetClass, number>>,
  placement: Partial<Record<AssetClass, PlacementTarget[]>>,
  toleranceAbs = 0,
): Strategy {
  return strat(partial, {
    placement: { ...DEFAULT_STRATEGY.placement, ...placement } as Strategy['placement'],
    toleranceAbs,
  });
}

export function tradeFor(trades: Trades, accountId: string, assetClass: AssetClass) {
  return trades.find(t => t.accountId === accountId && t.assetClass === assetClass);
}

export const NO_POSITIONS: Position[] = [];

export type SpilloverFlag = Extract<Flag, { kind: 'PLACEMENT_SPILLOVER' }>;

export const spillovers = (flags: Flag[]): SpilloverFlag[] =>
  flags.filter((f): f is SpilloverFlag => f.kind === 'PLACEMENT_SPILLOVER');
