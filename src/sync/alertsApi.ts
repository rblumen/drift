// src/sync/alertsApi.ts — the server's alert and history routes
// (spec-account-linking §5.13, §5.14, §6). Signed-in mode only: the client is
// passed in, never imported as a value, so guest mode loads no Supabase code
// and makes none of these requests.
//
// Errors are SyncApiError with a fixed code. `alerts_unavailable` means this
// user can't use alerts (alpha: only the personal key's owner can).

import type { SupabaseClient } from '@supabase/supabase-js';
import type { AlertRule, AlertSchedule, ClassState } from '../alerts/types';
import { SyncApiError } from './api';

export interface AlertEpisode {
  assetClass: string;
  direction: 'over' | 'under';
  since: string;
  emailed: boolean;
  closedOn: string | null;
}

export interface AlertSettingsInput {
  enabled: boolean;
  schedule: AlertSchedule;
  /** Weekday 0–6, Sunday first (weekly), or day of month 1–28 (monthly). */
  day: number | null;
  rule: AlertRule;
  windowDays: number;
  minDays: number;
}

export interface Alert extends AlertSettingsInput {
  id: string;
  portfolioId: string;
  lastRunAt: string | null;
  lastNotifiedAt: string | null;
  lastResult: 'in_band' | 'drift' | 'waiting' | 'error' | null;
  episodes: AlertEpisode[];
}

export interface HistoryClass { weight: number; target: number; tolerance: number; drift: number; state: ClassState }
export interface HistoryDay {
  /** `YYYY-MM-DD`. */
  date: string;
  inBand: boolean;
  classes: Record<string, HistoryClass>;
}

const CODE = /^[a-z][a-z_]{0,63}$/;
const API_TIMEOUT_MS = 20_000;
const unexpected = () => new SyncApiError('unexpected_response', false);

async function call(client: SupabaseClient, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  let token: string | undefined;
  try {
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    token = data.session?.access_token;
  } catch {
    throw new SyncApiError('session_unavailable', true);
  }
  if (!token) throw new SyncApiError('not_authenticated', false);

  let res: Response;
  let json: unknown = null;
  try {
    res = await fetch(`/api/v1/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch {
    throw new SyncApiError('network', true);
  }
  try {
    json = await res.json();
  } catch {
    // Not JSON (a proxy error page, or a cut-off reply): handled below.
  }
  if (!res.ok) {
    const error = (json as { error?: unknown } | null)?.error;
    throw new SyncApiError(
      typeof error === 'string' && CODE.test(error) ? error : `http_${res.status}`,
      res.status >= 500 || res.status === 429,
    );
  }
  if (typeof json !== 'object' || json === null) throw unexpected();
  return json as Record<string, unknown>;
}

export async function listAlerts(client: SupabaseClient): Promise<Alert[]> {
  const { alerts } = await call(client, 'GET', 'alerts');
  if (!Array.isArray(alerts)) throw unexpected();
  return alerts as Alert[];
}

/** Creates the alert for a portfolio, or replaces its settings. */
export async function saveAlert(client: SupabaseClient, portfolioId: string, input: AlertSettingsInput): Promise<Alert> {
  const { alert } = await call(client, 'PUT', `alerts/${encodeURIComponent(portfolioId)}`, input);
  if (typeof alert !== 'object' || alert === null) throw unexpected();
  return alert as Alert;
}

export async function deleteAlert(client: SupabaseClient, portfolioId: string): Promise<void> {
  await call(client, 'DELETE', `alerts/${encodeURIComponent(portfolioId)}`);
}

/** The portfolio's daily snapshots from `from` (a `YYYY-MM-DD` date) on, oldest
 *  first; everything when `from` is null. */
export async function fetchHistory(client: SupabaseClient, portfolioId: string, from: string | null): Promise<HistoryDay[]> {
  const query = from === null ? '' : `?from=${encodeURIComponent(from)}`;
  const { snapshots } = await call(client, 'GET', `portfolios/${encodeURIComponent(portfolioId)}/history${query}`);
  if (!Array.isArray(snapshots)) throw unexpected();
  return snapshots as HistoryDay[];
}
