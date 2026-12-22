// Writing the day's drift snapshots (spec-account-linking §5.14): one row per
// portfolio per trading day, weights, targets and bands only. Shared by the daily
// cron (§5.13) and a manual sync, so both compute a snapshot the same way.

import { portfolioSnapshot } from '../../src/alerts/portfolioDrift.js';
import { snapshotDate } from '../../src/alerts/snapshot.js';
import { isTradingDay, isWeekend } from '../../src/alerts/marketCalendar.js';
import { syncTimes } from '../../src/ingest/compose.js';
import { appStateSchema, type AppState } from '../../src/ingest/schema.js';
import type { AlertStore, StoredPortfolio } from './alertStore.js';
import { HttpError } from './errors.js';

export type SnapshotSource = 'cron' | 'sync';
export type SnapshotOutcome = 'written' | 'empty' | 'failed';

/** Sync results that still leave the stored holdings current enough to record. */
export const CURRENT_ENOUGH: ReadonlySet<string | null> = new Set([null, 'positions_skipped', 'stale_data', 'removal_pending']);

/** Why a day gets no snapshot: the market is closed. Null on a trading day.
 *  A snapshot on a closed day would repeat the day before and count twice in
 *  the alert rules (src/alerts/marketCalendar.ts). */
export function closedReason(date: string): 'weekend' | 'market_holiday' | null {
  if (isWeekend(date)) return 'weekend';
  return isTradingDay(date) ? null : 'market_holiday';
}

export interface ParsedPortfolio { id: string; state: AppState | null }

/** Stored states, checked. One that doesn't parse is null, and gets no snapshot. */
export function parsePortfolios(stored: StoredPortfolio[]): ParsedPortfolio[] {
  return stored.map(p => {
    const parsed = appStateSchema.safeParse(p.state);
    return { id: p.id, state: parsed.success ? (parsed.data as AppState) : null };
  });
}

export interface SnapshotRun {
  date: string;
  takenAt: string;
  sha: string;
  source: SnapshotSource;
  /** The sync didn't finish: portfolios with linked accounts get no row today. */
  syncFailed: boolean;
}

/** Runs each portfolio through the engine and writes its row. One portfolio's
 *  failure doesn't stop the others. No detail is kept: an engine or parse
 *  error could quote holdings. */
export async function writeSnapshots(
  store: Pick<AlertStore, 'linked' | 'writeSnapshot'>,
  portfolios: ParsedPortfolio[],
  run: SnapshotRun,
): Promise<{ outcomes: Map<string, SnapshotOutcome>; errors: number }> {
  const outcomes = new Map<string, SnapshotOutcome>();
  let errors = 0;
  for (const p of portfolios) {
    try {
      if (p.state === null) throw new HttpError(500, 'state_invalid');
      const linked = await store.linked(p.id);
      const hasLinked = linked.accounts.some(a => a.accountId !== null);
      if (hasLinked && run.syncFailed) {
        outcomes.set(p.id, 'failed');
        continue;
      }
      const body = portfolioSnapshot(p.state, linked.holdings, syncTimes(linked.accounts));
      if (body === null) {
        outcomes.set(p.id, 'empty');
        continue;
      }
      await store.writeSnapshot(p.id, {
        date: run.date, takenAt: run.takenAt, classes: body.classes, inBand: body.inBand,
        engineSha: run.sha, source: run.source,
      });
      outcomes.set(p.id, 'written');
    } catch {
      outcomes.set(p.id, 'failed');
      errors++;
    }
  }
  return { outcomes, errors };
}

/** After a manual sync: record today for each of the user's portfolios. The
 *  evening cron's row replaces it. Nothing on a weekend or market holiday, like the cron. */
export async function snapshotAfterSync(
  store: Pick<AlertStore, 'portfolios' | 'linked' | 'writeSnapshot'>,
  now: number,
  sha: string,
): Promise<number> {
  const date = snapshotDate(new Date(now));
  if (closedReason(date) !== null) return 0;
  const portfolios = parsePortfolios(await store.portfolios());
  const { outcomes } = await writeSnapshots(store, portfolios, {
    date, takenAt: new Date(now).toISOString(), sha, source: 'sync', syncFailed: false,
  });
  return [...outcomes.values()].filter(o => o === 'written').length;
}
