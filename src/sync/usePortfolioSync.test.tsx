// @vitest-environment jsdom
//
// Guest mode and demo mode never run a sync code path (spec §5.4; #272): the
// hook doesn't ask for the Supabase client unless the session is signed in and
// the demo isn't showing. Synthetic data only.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SupabaseClient } from '@supabase/supabase-js';
import { DEFAULT_APP_STATE } from '../store';
import type { AppState } from '../ingest/schema';
import { FakeSupabase, settle, type FakeClientHandle } from './testkit/fakeSupabase';
import { resetSessionForTests, startSession } from './session';

const ALEX = 'a0000000-0000-4000-8000-000000000001';
const server = { current: null as FakeSupabase | null };

const secondFactor = { pending: false };
const getSupabase = vi.fn(async (): Promise<SupabaseClient> => {
  const handle = server.current!.connect(ALEX);
  handle.needsSecondFactor = secondFactor.pending;
  return handle.client;
});
const navigate = vi.fn();
vi.mock('../routes', async orig => ({
  ...(await orig<typeof import('../routes')>()),
  navigate: (...a: unknown[]) => navigate(...a),
}));
vi.mock('./supabaseClient', async orig => ({
  ...(await orig<typeof import('./supabaseClient')>()),
  getSupabase: () => getSupabase(),
}));

const { usePortfolioSync } = await import('./usePortfolioSync');
type Sync = ReturnType<typeof usePortfolioSync>;

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let latest: Sync | null = null;
let state: AppState = DEFAULT_APP_STATE;

function Probe({ demo }: { demo: boolean }) {
  latest = usePortfolioSync({ isDemoMode: demo, getState: () => state, applyState: s => { state = s; } });
  return null;
}

async function render(demo: boolean) {
  if (!root) root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => { root!.render(<Probe demo={demo} />); });
}

async function signIn() {
  const auth = {
    getSession: async () => ({ data: { session: { user: { id: ALEX, email: null } } } }),
    onAuthStateChange: vi.fn(),
  };
  resetSessionForTests({ getClient: async () => ({ auth }) as never, hasStored: () => true });
  await startSession();
}

/** Let effects, the lazy import('./remoteStore') and the fake server run until
 *  `done()` holds (the dynamic import can take a while on a cold CI runner). */
async function until(done: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) {
    await act(async () => { await new Promise(r => setTimeout(r, 10)); });
  }
  await act(async () => { await settle(); });
}

beforeEach(() => {
  server.current = new FakeSupabase();
  server.current.addHousehold([{ userId: ALEX, role: 'owner', name: 'Alex' }]);
  getSupabase.mockClear();
  navigate.mockClear();
  secondFactor.pending = false;
  state = DEFAULT_APP_STATE;
  localStorage.clear();
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  resetSessionForTests();
});

describe('usePortfolioSync', () => {
  it('guest: inactive, never asks for the client, schedule is a no-op', async () => {
    resetSessionForTests({ hasStored: () => false });
    await render(false);
    expect(latest!.active).toBe(false);
    expect(latest!.snapshot).toBeNull();
    latest!.schedule({ ...DEFAULT_APP_STATE, freeCash: 1 });
    await settle();
    expect(getSupabase).not.toHaveBeenCalled();
  });

  it('signed in but in demo mode: never syncs', async () => {
    await signIn();
    await render(true);
    await settle();
    expect(latest!.active).toBe(false);
    expect(getSupabase).not.toHaveBeenCalled();
    expect(server.current!.portfolios.size).toBe(0);
  });

  it('signed in: starts the store; entering demo stops it; leaving demo starts it again', async () => {
    await signIn();
    await render(false);
    await until(() => latest!.snapshot?.status === 'synced');
    expect(getSupabase).toHaveBeenCalledTimes(1);
    expect(latest!.active).toBe(true);
    expect(latest!.snapshot).toMatchObject({ status: 'synced' });
    expect(server.current!.portfolios.size).toBe(1);

    await render(true);
    expect(latest!.active).toBe(false);
    expect(latest!.snapshot).toBeNull();
    // Demo edits reach nothing.
    latest!.schedule({ ...DEFAULT_APP_STATE, freeCash: 99 });
    await act(async () => { await settle(); });
    expect([...server.current!.portfolios.values()][0].revision).toBe(0);

    await render(false);
    await until(() => latest!.snapshot?.status === 'synced');
    expect(getSupabase).toHaveBeenCalledTimes(2);
    expect(latest!.snapshot).toMatchObject({ status: 'synced' });
  });

  it('aal1 session with an authenticator app: loads nothing and goes to the code step', async () => {
    secondFactor.pending = true;
    await signIn();
    await render(false);
    await until(() => navigate.mock.calls.length > 0);
    expect(navigate).toHaveBeenCalledWith('sign-in', { replace: true });
    expect(latest!.snapshot).toBeNull();
    // No upload offer, no portfolio created: the empty-looking account is never acted on.
    expect(server.current!.portfolios.size).toBe(0);
  });

  it('a session signed out elsewhere: the save fails once, nothing retries, and it goes to sign in', async () => {
    const handles: FakeClientHandle[] = [];
    getSupabase.mockImplementation(async () => {
      const handle = server.current!.connect(ALEX);
      handles.push(handle);
      return handle.client;
    });
    try {
      await signIn();
      await render(false);
      await until(() => latest!.snapshot?.status === 'synced');
      for (const h of handles) h.sessionEnded = true;
      state = { ...DEFAULT_APP_STATE, freeCash: 42 };
      latest!.schedule(state);
      await act(async () => { await latest!.retry(); });
      await until(() => navigate.mock.calls.length > 0);
      expect(latest!.snapshot).toMatchObject({ status: 'error', errorCode: 'not_authenticated' });
      expect(navigate).toHaveBeenCalledWith('sign-in', { replace: true });
      const saves = () => handles.flatMap(h => h.calls).filter(c => c === 'save_portfolio').length;
      const before = saves();
      await act(async () => { await new Promise(r => setTimeout(r, 200)); });
      expect(saves()).toBe(before);
      expect([...server.current!.portfolios.values()][0].revision).toBe(0);
    } finally {
      getSupabase.mockImplementation(async () => {
        const handle = server.current!.connect(ALEX);
        handle.needsSecondFactor = secondFactor.pending;
        return handle.client;
      });
    }
  });

  it('sign-out saves an edit still waiting for the debounce', async () => {
    const { saveBeforeSignOut } = await import('./localData');
    await signIn();
    await render(false);
    await until(() => latest!.snapshot?.status === 'synced');
    state = { ...DEFAULT_APP_STATE, freeCash: 42 };
    latest!.schedule(state);
    let saved: boolean | null = null;
    await act(async () => { saved = await saveBeforeSignOut(); });
    expect(saved).toBe(true);
    const row = [...server.current!.portfolios.values()][0];
    expect(row.revision).toBe(1);
  });
});
