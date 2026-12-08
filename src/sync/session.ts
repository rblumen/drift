// Signed-in state for the whole app (M4). A tiny external store, read in React
// with useSession().
//
// Starts as 'guest' unless this browser has a stored session, in which case it
// starts as 'loading' and startSession() confirms it. Nothing here loads the
// Supabase library until startSession() runs, and main.tsx calls that only when
// a session is stored or the page is an auth route (src/routes.ts).
//
// One user's data never stays in view for the next (#318). Whenever a signed-in
// session ends other than through sign-out (it expired or was revoked, another tab
// signed out, or a different user signed in), this browser's copy of the account
// is removed (localData.clearAccountData) and the page loads "/" again, so
// nothing of it stays in memory either. The same happens when the page opens and
// finds a signed-in user's cache with no session left, and after signOut()
// whenever a copy of the account is still here.

import { useSyncExternalStore } from 'react';
import type { SupabaseClient, Session } from '@supabase/supabase-js';
import { getSupabase, hasStoredSession } from './supabaseClient';
import { clearAccountData, hasAccountData } from './localData';

export type SessionState =
  | { status: 'guest' }
  | { status: 'loading' }
  | { status: 'signedIn'; userId: string; email: string | null };

type Listener = () => void;

interface SessionDeps {
  getClient: () => Promise<SupabaseClient>;
  hasStored: () => boolean;
  /** This browser holds a signed-in user's copy of the account. */
  hasAccountData: () => boolean;
  /** Remove it (localStorage only). */
  clearAccountData: () => void;
  /** Load "/" again, dropping everything in memory. */
  reload: () => void;
}

const defaultDeps: SessionDeps = {
  getClient: getSupabase,
  hasStored: () => hasStoredSession(),
  hasAccountData,
  clearAccountData,
  reload: () => { window.location.assign('/'); },
};

let deps: SessionDeps = defaultDeps;
let state: SessionState = initialState();
let started: Promise<void> | null = null;
/** Set while signOut() runs: its caller clears and navigates. */
let signingOut = false;
/** Set once this page has cleared an ended session's data and is reloading. */
let leaving = false;
const listeners = new Set<Listener>();

function initialState(): SessionState {
  if (deps.hasStored()) return { status: 'loading' };
  // A signed-in user's cache with no session left (it ended while no page was
  // open, or in a page that closed first): remove it before the app reads it.
  if (deps.hasAccountData()) deps.clearAccountData();
  return { status: 'guest' };
}

function set(next: SessionState): void {
  const before = state.status === 'signedIn' ? state.userId : null;
  const after = next.status === 'signedIn' ? next.userId : null;
  state = next;
  if (before !== null && after !== before && !signingOut) endAccount();
  for (const l of listeners) l();
}

/** The signed-in user's session ended, or another user's began, without
 *  signOut(): clear this browser's copy of the account and reload. */
function endAccount(): void {
  if (leaving) return;
  leaving = true;
  deps.clearAccountData();
  deps.reload();
}

/** True once the page is reloading after a session ended: the app must not
 *  save to localStorage again (it would write the old account's data back). */
export function isLeavingAccount(): boolean {
  return leaving;
}

function fromSession(session: Session | null): SessionState {
  if (!session) return { status: 'guest' };
  return { status: 'signedIn', userId: session.user.id, email: session.user.email ?? null };
}

/** Take a session from Auth. No session and none stored, while this browser
 *  still holds a signed-in user's cache: the session ended (expired or revoked,
 *  maybe before this page opened), so the cache goes too. A session still in
 *  storage (say, offline with an expired token) is still this user's: its cache
 *  stays. */
function follow(session: Session | null): void {
  const next = fromSession(session);
  if (next.status === 'guest' && !signingOut && !deps.hasStored() && deps.hasAccountData()) {
    state = next;
    endAccount();
    for (const l of listeners) l();
    return;
  }
  set(next);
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
      follow(data.session);
      if (leaving) return;
      client.auth.onAuthStateChange((_event, session) => follow(session));
    } catch {
      started = null;
      set({ status: 'guest' });
    }
  })();
  return started;
}

/** 'local': this device only. 'global': every device and browser signed in to
 *  the account. */
type SignOutScope = 'local' | 'global';

/** Sign out. 'local' (the default) ends this device's session; 'global' asks
 *  Auth to end every session of the account, which also cuts their access to
 *  the database at once (20261207121000_require_live_session). The library
 *  clears the stored session. Throws, keeping the session, if Auth can't be
 *  reached: a 'global' sign-out that didn't happen must not look done.
 *
 *  The caller clears what it means to clear and navigates (SignOutDialog), but
 *  a copy of the account left in this browser goes whoever signed out (the
 *  sign-in page signs out too, after a cancelled code): it is removed and "/"
 *  loads again, as when a session ends by itself. */
export async function signOut(scope: SignOutScope = 'local'): Promise<void> {
  const client = await deps.getClient();
  signingOut = true;
  try {
    const { error } = await client.auth.signOut({ scope });
    if (error) throw error;
    set({ status: 'guest' });
  } finally {
    signingOut = false;
  }
  if (deps.hasAccountData()) endAccount();
}

export function useSession(): SessionState {
  return useSyncExternalStore(subscribeSession, getSessionState, getSessionState);
}

/** Tests only: swap dependencies and reset to the initial state. */
export function resetSessionForTests(next: Partial<SessionDeps> = {}): void {
  deps = { ...defaultDeps, ...next };
  started = null;
  signingOut = false;
  leaving = false;
  listeners.clear();
  state = initialState();
}
