// src/sync/supportApi.ts — the signed-in half of "Report a problem"
// (spec-account-linking §5.9): the user's recent sync runs (read under RLS) and
// sending the report they reviewed. Signed-in mode only: the client is passed
// in, never imported as a value.

import type { SupabaseClient } from '@supabase/supabase-js';
import { toSyncError, SyncApiError } from './api';
import { callServer } from './serverApi';
import type { ReportBody, SyncRunSummary } from '../support/report';

/** The user's last few sync runs: IDs, codes, counts and times only. */
export async function fetchRecentSyncRuns(client: SupabaseClient, userId: string, limit = 5): Promise<SyncRunSummary[]> {
  let res: { data: unknown; error: unknown };
  try {
    res = await client
      .from('sync_runs')
      .select('id, trigger, status, error_code, started_at, finished_at, accounts_total, accounts_synced')
      .eq('user_id', userId)
      .order('started_at', { ascending: false })
      .limit(limit);
  } catch (err) {
    throw toSyncError(err);
  }
  if (res.error) throw toSyncError(res.error);
  type Raw = {
    id: number; trigger: string; status: string; error_code: string | null;
    started_at: string | null; finished_at: string | null;
    accounts_total: number | null; accounts_synced: number | null;
  };
  return ((res.data ?? []) as Raw[]).map(r => ({
    id: Number(r.id), trigger: r.trigger, status: r.status, errorCode: r.error_code,
    startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
    finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
    accountsTotal: r.accounts_total, accountsSynced: r.accounts_synced,
  }));
}

/** Sends the report; resolves to its number. */
export async function submitReport(client: SupabaseClient, body: ReportBody): Promise<number> {
  const res = await callServer(client, 'POST', 'support/reports', { body, timeoutMs: 30_000 });
  const id = Number(res.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new SyncApiError('unexpected_response', false);
  return id;
}
