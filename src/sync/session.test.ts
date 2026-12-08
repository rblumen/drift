import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
const OTHER = { user: { id: 'user-2', email: 'other@example.com' } };

/** This browser's storage, as the session store sees it: whether Auth has a
 *  stored session, and whether a signed-in user's copy of the account is here. */
let browser = { authStored: false, accountData: false, cleared: 0, reloads: 0 };
function local() {
  return {
    hasAccountData: () => browser.accountData,
    clearAccountData: () => { browser.accountData = false; browser.cleared += 1; },
    reload: () => { browser.reloads += 1; },
  };
}

describe('session store', () => {
  beforeEach(() => { browser = { authStored: false, accountData: false, cleared: 0, reloads: 0 }; });
  afterEach(() => resetSessionForTests());

  it('a stored session starts as loading, then becomes signed in', async () => {
    const { client } = fakeClient(SESSION);
    resetSessionForTests({ ...local(), getClient: async () => client, hasStored: () => true });
    expect(getSessionState()).toEqual({ status: 'loading' });
    await startSession();
    expect(getSessionState()).toEqual({ status: 'signedIn', userId: 'user-1', email: 'someone@example.com' });
  });

  it('is idempotent: one client, one auth listener', async () => {
    const { client, auth } = fakeClient(null);
    const getClient = vi.fn(async () => client);
    resetSessionForTests({ ...local(), getClient, hasStored: () => false });
    await Promise.all([startSession(), startSession()]);
    await startSession();
    expect(getClient).toHaveBeenCalledTimes(1);
    expect(auth.onAuthStateChange).toHaveBeenCalledTimes(1);
  });

  it('follows auth changes and notifies subscribers', async () => {
    const { client, emit } = fakeClient(null);
    resetSessionForTests({ ...local(), getClient: async () => client, hasStored: () => false });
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
    resetSessionForTests({ ...local(), getClient, hasStored: () => true });
    await startSession();
    expect(getSessionState()).toEqual({ status: 'guest' });
    const { client } = fakeClient(SESSION);
    getClient.mockResolvedValueOnce(client);
    await startSession();
    expect(getSessionState()).toMatchObject({ status: 'signedIn' });
  });

  it('signOut clears the local session', async () => {
    const { client, auth } = fakeClient(SESSION);
    resetSessionForTests({ ...local(), getClient: async () => client, hasStored: () => true });
    await startSession();
    await signOut();
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(getSessionState()).toEqual({ status: 'guest' });
  });

  it("signOut('global') asks Auth to end every session", async () => {
    const { client, auth } = fakeClient(SESSION);
    resetSessionForTests({ ...local(), getClient: async () => client, hasStored: () => true });
    await startSession();
    await signOut('global');
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'global' });
    expect(getSessionState()).toEqual({ status: 'guest' });
  });

  it('a sign-out Auth refuses (say, offline) throws and keeps the session', async () => {
    const { client, auth } = fakeClient(SESSION);
    auth.signOut.mockResolvedValueOnce({ error: new Error('offline') } as never);
    resetSessionForTests({ ...local(), getClient: async () => client, hasStored: () => true });
    await startSession();
    await expect(signOut('global')).rejects.toThrow('offline');
    expect(getSessionState()).toMatchObject({ status: 'signedIn' });
  });
});

// #318: one user's data never stays in view for the next.
describe('session store: a session that ends clears the account from this browser', () => {
  beforeEach(() => { browser = { authStored: true, accountData: true, cleared: 0, reloads: 0 }; });
  afterEach(() => resetSessionForTests());

  async function signedIn() {
    const fake = fakeClient(SESSION);
    resetSessionForTests({ ...local(), getClient: async () => fake.client, hasStored: () => browser.authStored });
    await startSession();
    expect(getSessionState()).toMatchObject({ status: 'signedIn', userId: 'user-1' });
    return fake;
  }

  it('expiry or revocation (Auth drops the session): clears and reloads', async () => {
    const { emit } = await signedIn();
    browser.authStored = false; // supabase-js removes the stored session, then says so
    emit(null);
    expect(getSessionState()).toEqual({ status: 'guest' });
    expect([browser.cleared, browser.reloads]).toEqual([1, 1]);
  });

  it('signed out in another tab: the same event, the same result', async () => {
    const { emit } = await signedIn();
    browser.authStored = false;
    emit(null); // SIGNED_OUT broadcast from the other tab
    emit(null); // repeated events don't clear twice
    expect([browser.cleared, browser.reloads]).toEqual([1, 1]);
  });

  it('a different user signs in (another tab): clears and reloads', async () => {
    const { emit } = await signedIn();
    emit(OTHER);
    expect([browser.cleared, browser.reloads]).toEqual([1, 1]);
  });

  it('the same user refreshing a token keeps everything', async () => {
    const { emit } = await signedIn();
    emit(SESSION);
    expect([browser.cleared, browser.reloads]).toEqual([0, 0]);
  });

  it('a session that ended while no page was open: cleared at start, before the app reads it', async () => {
    browser.authStored = false;
    resetSessionForTests({ ...local(), hasStored: () => browser.authStored });
    expect(getSessionState()).toEqual({ status: 'guest' });
    expect(browser.cleared).toBe(1);
    expect(browser.reloads).toBe(0); // nothing was loaded yet
  });

  it('a stored session Auth then refuses: clears and reloads', async () => {
    const { client } = fakeClient(null);
    resetSessionForTests({
      ...local(), getClient: async () => client,
      hasStored: () => browser.authStored,
    });
    browser.authStored = false; // refresh token rejected: supabase-js removed it
    await startSession();
    expect(getSessionState()).toEqual({ status: 'guest' });
    expect([browser.cleared, browser.reloads]).toEqual([1, 1]);
  });

  it('offline with an expired token (the session is still stored): the cache stays', async () => {
    const { client } = fakeClient(null);
    resetSessionForTests({ ...local(), getClient: async () => client, hasStored: () => browser.authStored });
    await startSession();
    expect(getSessionState()).toEqual({ status: 'guest' });
    expect([browser.cleared, browser.reloads]).toEqual([0, 0]);
  });

  it("a guest's own portfolio (no account copy here) is kept; the page still reloads", async () => {
    browser.accountData = false; // say, the upload offer was never answered
    const { emit } = await signedIn();
    browser.authStored = false;
    emit(null);
    expect(browser.reloads).toBe(1);
    expect(browser.cleared).toBe(1); // clearAccountData itself keeps a guest's portfolio (localData.test)
  });

  it('signOut() leaves no copy of the account, whoever calls it', async () => {
    const { auth } = await signedIn();
    auth.signOut.mockImplementationOnce(async () => { browser.authStored = false; return { error: null }; });
    await signOut();
    expect([browser.cleared, browser.reloads]).toEqual([1, 1]);
  });

  it('signOut() with no account copy (a cancelled sign-in code) does not reload', async () => {
    browser.accountData = false;
    await signedIn();
    await signOut();
    expect([browser.cleared, browser.reloads]).toEqual([0, 0]);
    expect(getSessionState()).toEqual({ status: 'guest' });
  });
});
