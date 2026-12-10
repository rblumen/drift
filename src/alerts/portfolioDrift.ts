// A saved portfolio plus its linked holdings → the day's drift snapshot
// (spec-account-linking §5.13 "Run", D14). Pure; the alert cron calls it
// server-side.
//
// It must compute what the app shows. The steps mirror src/App.tsx: compose
// the positions (manual rows, or the synced set where it is newer), add the
// built-in fund splits, run the engine with the portfolio's own inputs.

import { withBuiltinBlends } from '../data/totalInternationalFunds.js';
import { rebalance } from '../engine/rebalance.js';
import { composePositions, type LinkedHolding, type SyncTimes } from '../ingest/compose.js';
import type { AppState } from '../ingest/schema.js';
import { buildSnapshot, type SnapshotBody } from './snapshot.js';

/** The portfolio's snapshot as it stands, or null when it holds nothing. */
export function portfolioSnapshot(
  state: AppState,
  linked: LinkedHolding[] = [],
  times: SyncTimes = new Map(),
): SnapshotBody | null {
  const positions = composePositions(state, linked, times);
  const fundSplits = withBuiltinBlends(state.decompositions, state.tickerOverrides);
  const result = rebalance(
    state.accounts, positions, state.strategy, state.tickerOverrides, fundSplits,
    state.freeCash, state.plannedWithdrawal,
  );
  if (!(result.householdValue > 0)) return null;
  return buildSnapshot(result.driftSummary, state.strategy);
}
