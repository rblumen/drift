// src/sync/useHistory.ts — the signed-in portfolio's drift history (spec §5.14).
// Loads only while `active` (the History card is on screen), and never for
// guests: there is no portfolio ID then.

import { useEffect, useState } from 'react';
import { fetchHistory, type HistoryDay } from './alertsApi';
import { getSupabase } from './supabaseClient';

export type HistoryRange = '30d' | '90d' | '1y' | 'all';
export const RANGE_DAYS: Record<HistoryRange, number | null> = { '30d': 30, '90d': 90, '1y': 365, all: null };

export interface HistoryState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  days: HistoryDay[];
}

/** The `from` date for a range, counted back from `todayMs`. */
export function rangeStart(range: HistoryRange, todayMs: number): string | null {
  const days = RANGE_DAYS[range];
  return days === null ? null : new Date(todayMs - days * 86_400_000).toISOString().slice(0, 10);
}

export function useHistory(portfolioId: string | null, range: HistoryRange, active: boolean): HistoryState {
  const [state, setState] = useState<HistoryState & { key: string }>({ status: 'idle', days: [], key: '' });
  const key = `${portfolioId}:${range}`;

  useEffect(() => {
    if (portfolioId === null || !active) return;
    let cancelled = false;
    setState(s => ({ status: 'loading', days: s.key.split(':')[0] === portfolioId ? s.days : [], key }));
    void (async () => {
      try {
        const days = await fetchHistory(await getSupabase(), portfolioId, rangeStart(range, Date.now()));
        if (!cancelled) setState({ status: 'ready', days, key });
      } catch {
        if (!cancelled) setState({ status: 'error', days: [], key });
      }
    })();
    return () => { cancelled = true; };
  }, [portfolioId, range, active, key]);

  if (portfolioId === null) return { status: 'idle', days: [] };
  return { status: state.status, days: state.days };
}
