// src/sync/useLinkedData.ts — the signed-in portfolio's linked accounts and
// holdings, kept in memory only (spec-account-linking §4.5, §5.5).
//
// Guests and demo mode: no portfolio ID, so nothing is loaded or requested.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getSupabase } from './supabaseClient';
import { SyncApiError } from './api';
import { needsSecondFactor } from './usePortfolioSync';
import { navigate } from '../routes';
import { fetchLinkedData, linkedDriftAccountIds, type LinkedData } from './linkedApi';
import { readLinkedIds, writeLinkedIds } from './linkedMeta';
import { removableIds, syncTimes, type LinkedHolding, type SyncTimes } from '../ingest/compose';

export interface LinkedState {
  /** `none`: no signed-in portfolio. `error`: the load failed and nothing
   *  current was loaded. */
  status: 'none' | 'loading' | 'ready' | 'error';
  data: LinkedData | null;
  holdings: LinkedHolding[];
  /** The time of each linked Drift account's synced set. */
  times: SyncTimes;
  /** Linked Drift accounts with everything read, nothing left out, and some
   *  holdings: replaced manual rows may go without asking (#335). */
  completeIds: ReadonlySet<string>;
  /** Accounts that are or may be linked, without current holdings: don't edit. */
  unloadedIds: ReadonlySet<string>;
  /** True while results would miss linked holdings: don't recommend trades. */
  withheld: boolean;
  refresh: () => Promise<void>;
}

const NO_HOLDINGS: LinkedHolding[] = [];
const NO_TIMES: SyncTimes = new Map();
const NO_IDS: ReadonlySet<string> = new Set();

interface Options {
  portfolioId: string | null;
  /** Changes when another device's version of the portfolio arrives. */
  remoteVersion: number;
  isDemoMode: boolean;
  /** The app's accounts, to tell whether this device knows any to be linked. */
  accounts: { id: string }[];
}

interface Loaded { portfolioId: string; version: number; data: LinkedData }

export function useLinkedData({ portfolioId, remoteVersion, isDemoMode, accounts }: Options): LinkedState {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const latest = useRef(0);
  const id = isDemoMode ? null : portfolioId;
  const want = `${id}:${remoteVersion}`;

  // Read when called: a refresh asked for by an older render must load the current
  // version, not replace it with one that no longer counts.
  const wanted = useRef({ id, remoteVersion, want });
  wanted.current = { id, remoteVersion, want };

  const refresh = useCallback(async () => {
    const { id, remoteVersion, want } = wanted.current;
    const run = ++latest.current;
    if (id === null) return;
    setFailedFor(null);
    try {
      const client = await getSupabase();
      if (run !== latest.current) return;
      try {
        const data = await fetchLinkedData(client, id);
        if (run !== latest.current) return; // a newer load, or another portfolio
        writeLinkedIds(linkedDriftAccountIds(data));
        setLoaded({ portfolioId: id, version: remoteVersion, data });
      } catch (err) {
        if (run !== latest.current) return;
        setFailedFor(want);
        if (!(err instanceof SyncApiError) || err.code !== 'portfolio_unreadable') return;
        // Access is gone, so what was loaded can't be trusted either.
        setLoaded(null);
        if (await needsSecondFactor(client) && run === latest.current) navigate('sign-in', { replace: true });
      }
    } catch {
      if (run === latest.current) setFailedFor(want);
    }
  }, []);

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
      // eslint-disable-next-line react-hooks/exhaustive-deps -- `latest` is a request counter, not a DOM ref; the cleanup must bump the current value to cancel in-flight loads
      latest.current++;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [id, remoteVersion, refresh]);

  // Data for another portfolio is never shown, not even for one render. Data from
  // before another device's change still shows, but isn't current.
  const data = loaded !== null && loaded.portfolioId === id ? loaded.data : null;
  const current = data !== null && loaded!.version === remoteVersion;
  const status = id === null ? 'none' : current ? 'ready' : failedFor === want ? 'error' : 'loading';
  const times = useMemo(() => (data ? syncTimes(data.accounts) : NO_TIMES), [data]);
  const completeIds = useMemo(() => (data ? removableIds(times, data.accounts, data.holdings) : NO_IDS), [data, times]);
  // Until linked data loads for this version of the portfolio, any account may be
  // linked. With no portfolio (guest, or offline start), only those this device knows.
  const unloadedIds = useMemo(() => {
    if (isDemoMode || current) return NO_IDS;
    if (id !== null) return new Set(accounts.map(a => a.id));
    const known = new Set(readLinkedIds());
    return new Set(accounts.map(a => a.id).filter(a => known.has(a)));
  }, [isDemoMode, current, id, accounts]);

  return {
    status,
    data,
    holdings: data?.holdings ?? NO_HOLDINGS,
    times,
    completeIds,
    unloadedIds,
    withheld: status === 'loading' || status === 'error' || unloadedIds.size > 0,
    refresh,
  };
}
