import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSessionState, resetSessionForTests, signOut, startSession, subscribeSession } from './session';

type AuthCallback = (event: string, session: unknown) => void;

function fakeClient(session: unknown) {
  let callback: AuthCallback = () => {};
  const auth = {
    getSession: vi.fn(async () => ({ data: { session } })),
    onAuthStateChange: vi.fn((cb: AuthCallback) => { callback = cb; return { data: { subscription: { unsubscribe() {} } } }; }),
    signOut: vi.fn(async () => ({ error: null })),
  };
  return { client: { auth } as never, auth, emit: (s: unknown) => callback('SIGNED_IN', s) };
}

const SESSION = { user: { id: 'user-1', email: 'someone@example.com' } };

describe('session store', () => {
  afterEach(() => resetSessionForTests());

  it('a stored session starts as loading, then becomes signed in', async () => {
    const { client } = fakeClient(SESSION);
    resetSessionForTests({ getClient: async () => client, hasStored: () => true });
    expect(getSessionState()).toEqual({ status: 'loading' });
    await startSession();
    expect(getSessionState()).toEqual({ status: 'signedIn', userId: 'user-1', email: 'someone@example.com' });
  });

  it('is idempotent: one client, one auth listener', async () => {
    const { client, auth } = fakeClient(null);
    const getClient = vi.fn(async () => client);
    resetSessionForTests({ getClient, hasStored: () => false });
    await Promise.all([startSession(), startSession()]);
    await startSession();
    expect(getClient).toHaveBeenCalledTimes(1);
    expect(auth.onAuthStateChange).toHaveBeenCalledTimes(1);
  });

  it('follows auth changes and notifies subscribers', async () => {
    const { client, emit } = fakeClient(null);
    resetSessionForTests({ getClient: async () => client, hasStored: () => false });
    await startSession();
    const listener = vi.fn();
    subscribeSession(listener);
    emit(SESSION);
    expect(listener).toHaveBeenCalled();
    expect(getSessionState()).toMatchObject({ status: 'signedIn', userId: 'user-1' });
    emit(null);
    expect(getSessionState()).toEqual({ status: 'guest' });
  });

  it('falls back to guest when the client cannot load, and can retry', async () => {
    const getClient = vi.fn().mockRejectedValueOnce(new Error('offline'));
    resetSessionForTests({ getClient, hasStored: () => true });
    await startSession();
    expect(getSessionState()).toEqual({ status: 'guest' });
    const { client } = fakeClient(SESSION);
    getClient.mockResolvedValueOnce(client);
    await startSession();
    expect(getSessionState()).toMatchObject({ status: 'signedIn' });
  });

  it('signOut clears the local session', async () => {
    const { client, auth } = fakeClient(SESSION);
    resetSessionForTests({ getClient: async () => client, hasStored: () => true });
    await startSession();
    await signOut();
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(getSessionState()).toEqual({ status: 'guest' });
  });
});
