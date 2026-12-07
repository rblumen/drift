// src/sync/usePortfolioSync.ts — connects App's state to the signed-in
// portfolio (spec-account-linking §5.3, §5.4).
//
// Guest mode: does nothing. No sync code is loaded and no request is made
// unless useSession() says 'signedIn'. Demo mode never syncs: the store is torn
// down while ?demo / "Try the demo" is showing and started again on exit, when
// it re-reads the server and the restored local portfolio.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useSession } from './session';
import { getSupabase } from './supabaseClient';
import { registerSaveBeforeSignOut } from './localData';
import type { AppState } from '../ingest/schema';
import type { MergeSection, MergeSide } from './merge';
import type { RemoteStore, SyncSnapshot } from './remoteStore';
import { navigate } from '../routes';
import { SyncApiError } from './api';
import type { SupabaseClient } from '@supabase/supabase-js';

/** True when this session must enter the authenticator code first: it is at
 *  aal1 and the user has a verified factor. The database then returns no rows
 *  and refuses every RPC (migration 20261130120000_require_aal2), so loading
 *  would look like an empty account. */
export async function needsSecondFactor(client: SupabaseClient): Promise<boolean> {
  const { data, error } = await client.auth.mfa.getAuthenticatorAssuranceLevel();
  if (error) throw error;
  return data.currentLevel === 'aal1' && data.nextLevel === 'aal2';
}

/** False when Auth refuses to refresh this session: it was signed out (on
 *  another device, or everywhere) or revoked. supabase-js then removes the
 *  stored session itself. Being offline doesn't count: that says nothing about
 *  the session. */
export async function sessionStillLive(client: SupabaseClient): Promise<boolean> {
  try {
    const { data, error } = await client.auth.refreshSession();
    if (error) return error.name === 'AuthRetryableFetchError';
    return data.session !== null;
  } catch {
    return true;
  }
}

export interface PortfolioSync {
  /** Signed in and not in demo mode. */
  active: boolean;
  /** Null until the store has loaded (and always in guest mode). */
  snapshot: SyncSnapshot | null;
  /** Call from the autosave with the state just saved locally. */
  schedule: (state: AppState) => void;
  chooseUpload: (choice: 'upload' | 'empty') => Promise<void>;
  chooseReplace: (choice: 'remote' | 'local') => void;
  resolveConflict: (choices: Partial<Record<MergeSection, MergeSide>>) => void;
  retry: () => void;
  /** Save a change with linked-account mappings, in one call (RemoteStore.saveMapped). */
  saveMapped: (build: (state: AppState) => AppState, mappings: Record<string, string | null>) => Promise<void>;
}

interface Options {
  isDemoMode: boolean;
  /** The app's current state. */
  getState: () => AppState;
  /** Replace the app's state. */
  applyState: (state: AppState) => void;
}

const noSubscribe = () => () => {};
const noSnapshot = () => null;

export function usePortfolioSync({ isDemoMode, getState, applyState }: Options): PortfolioSync {
  const session = useSession();
  const userId = session.status === 'signedIn' ? session.userId : null;
  const active = userId !== null && !isDemoMode;

  const [store, setStore] = useState<RemoteStore | null>(null);
  const storeRef = useRef<RemoteStore | null>(null);
  const clientRef = useRef<SupabaseClient | null>(null);
  const getRef = useRef(getState);
  const applyRef = useRef(applyState);
  getRef.current = getState;
  applyRef.current = applyState;

  useEffect(() => {
    if (!active || userId === null) return;
    let cancelled = false;
    let created: RemoteStore | null = null;
    let unregisterSave: (() => void) | null = null;

    void (async () => {
      const [mod, client] = await Promise.all([import('./remoteStore'), getSupabase()]);
      if (cancelled) return;
      // The sign-in page asks for the code, then returns home and this runs again.
      if (await needsSecondFactor(client)) {
        if (!cancelled) navigate('sign-in', { replace: true });
        return;
      }
      if (cancelled) return;
      clientRef.current = client;
      created = new mod.RemoteStore({
        client,
        userId,
        getLocal: () => getRef.current(),
        apply: s => applyRef.current(s),
      });
      storeRef.current = created;
      setStore(created);
      const store = created;
      unregisterSave = registerSaveBeforeSignOut(async () => {
        await store.flushNow();
        // 'synced': started, nothing waiting, no failed save, no open conflict.
        return store.getSnapshot().status === 'synced';
      });
      await store.start();
    })().catch(() => { /* client unavailable: the app stays local-only */ });

    const onOnline = () => { void storeRef.current?.retryNow(); };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void storeRef.current?.refresh();
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      cancelled = true;
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      unregisterSave?.();
      created?.dispose();
      storeRef.current = null;
      clientRef.current = null;
      setStore(null);
    };
  }, [active, userId]);

  const snapshot = useSyncExternalStore(
    store ? store.subscribe : noSubscribe,
    store ? store.getSnapshot : noSnapshot,
    noSnapshot,
  );

  // A factor verified on another device makes this device's aal1 session lose
  // access mid-session: the next save fails with mfa_required.
  // A session signed out on another device ("Sign out everywhere") or revoked
  // fails with not_authenticated (20261207120000_require_live_session). That
  // error is permanent, so nothing retries; ask Auth for a fresh token once. If
  // the session is gone, the refresh fails, supabase-js drops the stored session
  // (signed in → guest), and the user goes to sign in.
  const errorCode = snapshot?.errorCode ?? null;
  useEffect(() => {
    if (!active) return;
    if (errorCode === 'mfa_required') { navigate('sign-in', { replace: true }); return; }
    if (errorCode !== 'not_authenticated') return;
    const client = clientRef.current;
    if (!client) return;
    void sessionStillLive(client).then(live => {
      if (!live) navigate('sign-in', { replace: true });
    });
  }, [active, errorCode]);

  const schedule = useCallback((s: AppState) => { storeRef.current?.schedule(s); }, []);
  const chooseUpload = useCallback(
    (c: 'upload' | 'empty') => storeRef.current?.chooseUpload(c) ?? Promise.resolve(),
    [],
  );
  const chooseReplace = useCallback((c: 'remote' | 'local') => { void storeRef.current?.chooseReplace(c); }, []);
  const resolveConflict = useCallback(
    (choices: Partial<Record<MergeSection, MergeSide>>) => { storeRef.current?.resolveConflict(choices); },
    [],
  );
  const retry = useCallback(() => { void storeRef.current?.retryNow(); }, []);

  const saveMapped = useCallback(
    async (build: (state: AppState) => AppState, mappings: Record<string, string | null>) => {
      if (!storeRef.current) throw new SyncApiError('not_synced', true);
      await storeRef.current.saveMapped(build, mappings);
    },
    [],
  );

  return { active, saveMapped, snapshot: active ? snapshot : null, schedule, chooseUpload, chooseReplace, resolveConflict, retry };
}
