// @vitest-environment jsdom
//
// App behavior that depends on the session (M4 follow-up, #272): a signed-in
// user on a browser with nothing saved goes straight to the app (their
// portfolio comes from the account), the account menu shows, and "Clear all
// data" says it clears the account on every device. Guests are unchanged.
//
// Same harness as App.shell.test.tsx: App reads localStorage at module scope,
// so each test sets up storage and the session mock, then imports a fresh App.
// The sync hook is stubbed: these tests are about the shell, not sync.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionState } from './sync/session';
// Warm the App module graph at collect time (see App.demo-mode.test.tsx, #175).
import './App';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let session: SessionState = { status: 'guest' };
let container: HTMLDivElement;
let root: Root | null = null;

async function renderApp(state: SessionState): Promise<void> {
  session = state;
  vi.doMock('./sync/session', async orig => ({
    ...(await orig<typeof import('./sync/session')>()),
    useSession: () => session,
    getSessionState: () => session,
  }));
  vi.doMock('./sync/usePortfolioSync', () => ({
    usePortfolioSync: () => ({
      active: session.status === 'signedIn', snapshot: null,
      schedule() {}, chooseUpload: async () => {}, chooseReplace() {}, resolveConflict() {}, retry() {},
    }),
  }));
  const { default: App } = await import('./App');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<App />); });
}

const rail = () => document.querySelector('[role="tablist"][aria-orientation="vertical"]');
const accountMenus = () => document.querySelectorAll('button[aria-haspopup="menu"]');

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

afterEach(async () => {
  if (root) { await act(async () => { root!.unmount(); }); root = null; }
  container?.remove();
  vi.doUnmock('./sync/session');
  vi.doUnmock('./sync/usePortfolioSync');
});

describe('App with a session', { timeout: 30_000 }, () => {
  it('guest with nothing saved: the landing page, no account menu', async () => {
    await renderApp({ status: 'guest' });
    expect(rail()).toBeNull();
    expect(accountMenus()).toHaveLength(0);
  });

  it('signed in with nothing saved: straight to the app, with the account menu', async () => {
    await renderApp({ status: 'signedIn', userId: 'u1', email: 'pat@example.com' });
    expect(rail()).not.toBeNull();
    // Rail (desktop) and top bar (mobile) each render one.
    expect(accountMenus()).toHaveLength(2);
  });

  it('a stored session still loading with nothing saved: the app, not the landing page', async () => {
    await renderApp({ status: 'loading' });
    expect(rail()).not.toBeNull();
  });

  it('Clear all data says it clears the account on every device when signed in', async () => {
    await renderApp({ status: 'signedIn', userId: 'u1', email: 'pat@example.com' });
    const clear = document.querySelector<HTMLButtonElement>('button[aria-label="Clear all data"]')!;
    await act(async () => { clear.click(); });
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toMatch(/from your Drift account, on every device/);
    expect(dialog.textContent).toContain('Clear everywhere');
  });
});
