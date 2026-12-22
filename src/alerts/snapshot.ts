// Builds one day of drift history from an engine result (spec-account-linking
// §4.2 `portfolio_snapshots`, §5.14). Pure.
//
// Weights only: what comes out carries no dollar values, prices, tickers or
// account names, so history adds no stored market data. The numbers are the
// engine's own drift summary, the same one Overview and Results show, so the
// History chart and the alert rules can't disagree with "Drift today".

import type { DriftSummary, Strategy } from '../engine/types.js';
import { effectiveTolerance } from '../engine/utils.js';
import type { SnapshotClasses } from './types.js';

export interface SnapshotBody {
  classes: SnapshotClasses;
  /** Every class in band. */
  inBand: boolean;
}

/**
 * @param drift    `RebalanceResult.driftSummary` for the portfolio as it stands.
 * @param strategy The strategy that result was computed with (for the bands).
 */
export function buildSnapshot(drift: DriftSummary, strategy: Strategy): SnapshotBody {
  const classes: SnapshotClasses = {};
  for (const c of drift.classes) {
    classes[c.assetClass] = {
      weight: c.current,
      target: c.target,
      tolerance: effectiveTolerance(c.assetClass, strategy),
      drift: c.drift,
      // The engine's test: outside the band AND worth at least the minimum trade.
      state: !c.outOfBand ? 'in' : c.drift > 0 ? 'over' : 'under',
    };
  }
  return { classes, inBand: drift.outOfBandCount === 0 };
}

/** The calendar date, `YYYY-MM-DD`, in US Eastern time: the day the markets
 *  and the cron's trading-day schedule go by. */
export function snapshotDate(at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(at);
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}
