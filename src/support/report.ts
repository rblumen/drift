// src/support/report.ts — building a problem report in the browser
// (spec-account-linking §5.9). Pure apart from reading the in-memory
// diagnostics. The user sees exactly this object before it is sent (signed in)
// or downloaded (guest mode, where nothing is sent).

import type { AppState } from '../ingest/schema';
import { anonymizeSnapshot } from '../ingest/reportSafety';
import { recentClientErrors, recentFailedRequests } from './diagnostics';

export interface SyncRunSummary {
  id: number; trigger: string; status: string; errorCode: string | null;
  startedAt: string | null; finishedAt: string | null;
  accountsTotal: number | null; accountsSynced: number | null;
}

export interface ReportBody {
  kind: 'problem' | 'feedback';
  description: string;
  diagnostics: {
    app: string;
    sha: string;
    browser: string;
    tab: string;
    errors: ReturnType<typeof recentClientErrors>;
    failedRequests: ReturnType<typeof recentFailedRequests>;
    syncRuns: SyncRunSummary[];
  };
  /** The anonymized portfolio, only when the user ticked the box. */
  snapshot: AppState | null;
}

export interface BuildOptions {
  description: string;
  tab: string;
  syncRuns: SyncRunSummary[];
  /** The portfolio as shown (linked holdings included), when the user opted in. */
  snapshot: AppState | null;
  app?: string;
  sha?: string;
  browser?: string;
}

export function buildReport(o: BuildOptions): ReportBody {
  return {
    kind: 'problem',
    description: o.description.trim(),
    diagnostics: {
      app: o.app ?? __BUILD_VERSION__,
      // One commit builds the app and the engine (D9), so this is the engine's SHA too.
      sha: o.sha ?? __COMMIT_SHA__,
      browser: (o.browser ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent)).slice(0, 300),
      tab: o.tab,
      errors: recentClientErrors(),
      failedRequests: recentFailedRequests(),
      syncRuns: o.syncRuns,
    },
    snapshot: o.snapshot ? anonymizeSnapshot(o.snapshot) : null,
  };
}

/** The guest-mode file: the same report, for the user to email if they choose. */
export function reportFileName(now = new Date()): string {
  return `drift-problem-report-${now.toISOString().slice(0, 10)}.json`;
}
