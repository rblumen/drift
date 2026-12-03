// src/sync/useLinkedData.ts — the signed-in portfolio's linked accounts and
// holdings, kept in memory only (spec-account-linking §4.5, §5.5).
//
// Guests and demo mode: no portfolio ID, so nothing is loaded or requested.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getSupabase } from './supabaseClient';
import { fetchLinkedData, linkedDriftAccountIds, type LinkedData } from './linkedApi';
import { readLinkedIds, writeLinkedIds } from './linkedMeta';
import { syncTimes, type LinkedHolding, type SyncTimes } from '../ingest/compose';

export interface LinkedState {
  /** `none`: no signed-in portfolio. `error`: nothing loaded yet and the load failed. */
  status: 'none' | 'loading' | 'ready' | 'error';
  data: LinkedData | null;
  holdings: LinkedHolding[];
  /** The time of each linked Drift account's synced set. */
  times: SyncTimes;
  /** Linked Drift accounts with everything read and nothing left out. */
  completeIds: ReadonlySet<string>;
  /** True while results would miss linked holdings: don't recommend trades. */
  withheld: boolean;
  refresh: () => Promise<void>;
}

const NO_HOLDINGS: LinkedHolding[] = [];
const NO_TIMES: SyncTimes = new Map();
const NO_IDS: ReadonlySet<string> = new Set();

interface Options {
  portfolioId: string | null;
  isDemoMode: boolean;
  /** The app's accounts, to tell whether this device knows any to be linked. */
  accounts: { id: string }[];
}

export function useLinkedData({ portfolioId, isDemoMode, accounts }: Options): LinkedState {
  const [loaded, setLoaded] = useState<{ portfolioId: string; data: LinkedData } | null>(null);
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const latest = useRef(0);
  const id = isDemoMode ? null : portfolioId;

  const refresh = useCallback(async () => {
    const run = ++latest.current;
    if (id === null) return;
    setFailedFor(null);
    try {
      const client = await getSupabase();
      if (run !== latest.current) return;
      const data = await fetchLinkedData(client, id);
      if (run !== latest.current) return; // a newer load, or another portfolio
      writeLinkedIds(linkedDriftAccountIds(data));
      setLoaded({ portfolioId: id, data });
    } catch {
      if (run === latest.current) setFailedFor(id);
    }
  }, [id]);

  useEffect(() => {
    if (id === null) {
      latest.current++;
      setLoaded(null);
      return;
    }
    void refresh();
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh(); };
    const onOnline = () => { void refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      latest.current++;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [id, refresh]);

  // Data for another portfolio is never shown, not even for one render.
  const data = loaded !== null && loaded.portfolioId === id ? loaded.data : null;
  const status = id === null ? 'none' : data ? 'ready' : failedFor === id ? 'error' : 'loading';
  const times = useMemo(() => (data ? syncTimes(data.accounts) : NO_TIMES), [data]);
  const completeIds = useMemo(() => (data
    ? new Set([...times.keys()].filter(d => data.accounts.every(a => a.accountId !== d || a.holdingsComplete)))
    : NO_IDS), [data, times]);
  const knownLinked = useMemo(() => {
    if (isDemoMode || data) return false;
    const known = new Set(readLinkedIds());
    return accounts.some(a => known.has(a.id));
  }, [isDemoMode, data, accounts]);

  return {
    status,
    data,
    holdings: data?.holdings ?? NO_HOLDINGS,
    times,
    completeIds,
    withheld: status === 'loading' || status === 'error' || knownLinked,
    refresh,
  };
}
