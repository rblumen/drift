// Signed-in state for the whole app (M4). A tiny external store, read in React
// with useSession().
//
// Starts as 'guest' unless this browser has a stored session, in which case it
// starts as 'loading' and startSession() confirms it. Nothing here loads the
// Supabase library until startSession() runs, and main.tsx calls that only when
// a session is stored or the page is an auth route (src/routes.ts).

import { useSyncExternalStore } from 'react';
import type { SupabaseClient, Session } from '@supabase/supabase-js';
import { getSupabase, hasStoredSession } from './supabaseClient';

export type SessionState =
  | { status: 'guest' }
  | { status: 'loading' }
  | { status: 'signedIn'; userId: string; email: string | null };

type Listener = () => void;

export interface SessionDeps {
  getClient: () => Promise<SupabaseClient>;
  hasStored: () => boolean;
}

const defaultDeps: SessionDeps = { getClient: getSupabase, hasStored: () => hasStoredSession() };

let deps: SessionDeps = defaultDeps;
let state: SessionState = initialState();
let started: Promise<void> | null = null;
const listeners = new Set<Listener>();

function initialState(): SessionState {
  return deps.hasStored() ? { status: 'loading' } : { status: 'guest' };
}

function set(next: SessionState): void {
  state = next;
  for (const l of listeners) l();
}

function fromSession(session: Session | null): SessionState {
  if (!session) return { status: 'guest' };
  return { status: 'signedIn', userId: session.user.id, email: session.user.email ?? null };
}

export function getSessionState(): SessionState {
  return state;
}

export function subscribeSession(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Load the client, read any stored session, and follow sign-in/sign-out from
 *  then on. Idempotent. On failure (offline, guest-only build) the app stays a
 *  guest; a stored session is kept for the next try. */
export function startSession(): Promise<void> {
  if (started) return started;
  if (state.status === 'guest' && deps.hasStored()) set({ status: 'loading' });
  started = (async () => {
    try {
      const client = await deps.getClient();
      const { data } = await client.auth.getSession();
      set(fromSession(data.session));
      client.auth.onAuthStateChange((_event, session) => set(fromSession(session)));
    } catch {
      started = null;
      set({ status: 'guest' });
    }
  })();
  return started;
}

/** 'local': this device only. 'global': every device and browser signed in to
 *  the account. */
export type SignOutScope = 'local' | 'global';

/** Sign out. 'local' (the default) ends this device's session; 'global' asks
 *  Auth to end every session of the account, which also cuts their access to
 *  the database at once (20261207121000_require_live_session). The library
 *  clears the stored session. Throws, keeping the session, if Auth can't be
 *  reached: a 'global' sign-out that didn't happen must not look done. */
export async function signOut(scope: SignOutScope = 'local'): Promise<void> {
  const client = await deps.getClient();
  const { error } = await client.auth.signOut({ scope });
  if (error) throw error;
  set({ status: 'guest' });
}

export function useSession(): SessionState {
  return useSyncExternalStore(subscribeSession, getSessionState, getSessionState);
}

/** Tests only: swap dependencies and reset to the initial state. */
export function resetSessionForTests(next: Partial<SessionDeps> = {}): void {
  deps = { ...defaultDeps, ...next };
  started = null;
  listeners.clear();
  state = initialState();
}
