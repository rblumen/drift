// @vitest-environment jsdom
//
// Account menu and sign-out (M4 follow-up, #272). Synthetic values only.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionState } from '../../sync/session';

let session: SessionState = { status: 'guest' };
const signOut = vi.fn(async (_scope?: 'local' | 'global') => {});
vi.mock('../../sync/session', () => ({ useSession: () => session, signOut: (scope?: 'local' | 'global') => signOut(scope) }));
const navigate = vi.fn();
vi.mock('../../routes', () => ({ navigate: (...a: unknown[]) => navigate(...a) }));

import { AccountMenu } from './AccountMenu';
import { afterSignOut, SignOutDialog } from './SignOutDialog';
import { clearLocalPortfolio, hasUnsyncedLocalEdits, registerSaveBeforeSignOut, saveBeforeSignOut } from '../../sync/localData';
import { saveState, saveBackup, DEFAULT_APP_STATE } from '../../store';
import { writeSyncMeta, SYNC_META_KEY } from '../../sync/syncMeta';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const EMAIL = 'pat@example.com';
let root: Root;
let container: HTMLDivElement;
const go = vi.fn();

async function render(placement: 'rail' | 'header' = 'rail') {
  await act(async () => { root.render(<AccountMenu placement={placement} />); });
}
const buttonNamed = (name: string) =>
  [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === name) as HTMLButtonElement | undefined;
const menuButton = () => container.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement | null;
const key = async (el: Element, k: string) => {
  await act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });
};
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

beforeEach(() => {
  localStorage.clear();
  session = { status: 'signedIn', userId: 'u1', email: EMAIL };
  signOut.mockReset();
  signOut.mockImplementation(async () => {});
  navigate.mockClear();
  go.mockClear();
  afterSignOut.go = go;
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  document.body.innerHTML = '';
});

describe('AccountMenu', () => {
  it('offers Drift alerts first, only when it is given a way to open them', async () => {
    await render();
    await act(async () => { menuButton()!.click(); });
    expect(buttonNamed('Drift alerts')).toBeUndefined();
    await key(document.activeElement!, 'Escape');

    const onAlerts = vi.fn();
    await act(async () => { root.render(<AccountMenu placement="rail" onAlerts={onAlerts} />); });
    await act(async () => { menuButton()!.click(); });
    expect(document.activeElement).toBe(buttonNamed('Drift alerts'));
    await key(document.activeElement!, 'ArrowDown');
    expect(document.activeElement?.textContent).toContain('Profile');
    await act(async () => { buttonNamed('Drift alerts')!.click(); });
    expect(onAlerts).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('renders nothing for guests or while a session is loading', async () => {
    session = { status: 'guest' };
    await render();
    expect(container.innerHTML).toBe('');
    session = { status: 'loading' };
    await render();
    expect(container.innerHTML).toBe('');
  });

  it('rail: shows the email; opens a menu with Profile & security and Sign out', async () => {
    await render();
    const btn = menuButton()!;
    expect(btn.textContent).toContain(EMAIL);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    await act(async () => { btn.click(); });
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    const items = [...container.querySelectorAll('[role="menuitem"]')].map(e => e.textContent);
    expect(items).toEqual(['Profile & security', 'Sign out']);
    expect(document.activeElement?.textContent).toBe('Profile & security');
  });

  it('header: icon only, with an accessible name', async () => {
    await render('header');
    expect(menuButton()!.getAttribute('aria-label')).toBe('Account menu');
    expect(menuButton()!.textContent).not.toContain(EMAIL);
  });

  it('arrow keys move focus; Escape closes and returns focus to the button', async () => {
    await render();
    await act(async () => { menuButton()!.click(); });
    const menu = container.querySelector('[role="menu"]')!;
    await key(menu, 'ArrowDown');
    expect(document.activeElement?.textContent).toBe('Sign out');
    await key(menu, 'ArrowDown');
    expect(document.activeElement?.textContent).toBe('Profile & security');
    await key(menu, 'Escape');
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(menuButton());
  });

  it('a click outside closes the menu', async () => {
    await render();
    await act(async () => { menuButton()!.click(); });
    await act(async () => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it('Profile & security goes to /profile', async () => {
    await render();
    await act(async () => { menuButton()!.click(); });
    await act(async () => { buttonNamed('Profile & security')!.click(); });
    expect(navigate).toHaveBeenCalledWith('profile');
  });
});

describe('sign out', () => {
  async function clickSignOut() {
    await render();
    await act(async () => { menuButton()!.click(); });
    await act(async () => { buttonNamed('Sign out')!.click(); });
    await flush();
  }
  const dialog = () => document.querySelector('[role="alertdialog"]');

  it('signs out at once and clears the portfolio, backups and sync data', async () => {
    saveState({ ...DEFAULT_APP_STATE, freeCash: 5 });
    saveBackup({ ...DEFAULT_APP_STATE, freeCash: 5 });
    writeSyncMeta({ userId: 'u1', portfolioId: 'p1', revision: 1, base: { ...DEFAULT_APP_STATE, freeCash: 5 } });
    localStorage.setItem('some-ui-preference', '1');
    await clickSignOut();
    expect(dialog()).toBeNull();
    expect(signOut).toHaveBeenCalledTimes(1);
    // The account menu signs out this device only.
    expect(signOut).toHaveBeenCalledWith('local');
    expect(localStorage.getItem('rebalancer-v1')).toBeNull();
    expect(localStorage.getItem('rebalancer-v1-backups')).toBeNull();
    expect(localStorage.getItem(SYNC_META_KEY)).toBeNull();
    // Preferences that aren't portfolio data stay.
    expect(localStorage.getItem('some-ui-preference')).toBe('1');
    expect(go).toHaveBeenCalled();
  });

  it('a failed sign-out keeps everything, says so, and can try again', async () => {
    saveState({ ...DEFAULT_APP_STATE, freeCash: 5 });
    signOut.mockRejectedValueOnce(new Error('offline'));
    await clickSignOut();
    expect(localStorage.getItem('rebalancer-v1')).not.toBeNull();
    expect(go).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toMatch(/Couldn't sign out/);
    await act(async () => { buttonNamed('Try again')!.click(); });
    await flush();
    expect(localStorage.getItem('rebalancer-v1')).toBeNull();
    expect(go).toHaveBeenCalled();
  });

  it('asks first when this browser has changes the account may not have', async () => {
    writeSyncMeta({ userId: 'u1', portfolioId: 'p1', revision: 1, base: DEFAULT_APP_STATE });
    saveState({ ...DEFAULT_APP_STATE, freeCash: 5 });
    await clickSignOut();
    expect(signOut).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toMatch(/couldn't save your latest changes/);
    await act(async () => { buttonNamed('Sign out anyway')!.click(); });
    await flush();
    expect(signOut).toHaveBeenCalled();
    expect(localStorage.getItem('rebalancer-v1')).toBeNull();
  });

  it('saves waiting changes first, then signs out without asking', async () => {
    writeSyncMeta({ userId: 'u1', portfolioId: 'p1', revision: 1, base: DEFAULT_APP_STATE });
    saveState({ ...DEFAULT_APP_STATE, freeCash: 5 });
    const save = vi.fn(async () => true);
    const unregister = registerSaveBeforeSignOut(save);
    try {
      await clickSignOut();
    } finally { unregister(); }
    expect(save).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
    expect(signOut).toHaveBeenCalled();
    expect(localStorage.getItem('rebalancer-v1')).toBeNull();
  });

  it('asks when the save before signing out fails', async () => {
    const unregister = registerSaveBeforeSignOut(async () => false);
    try {
      await clickSignOut();
    } finally { unregister(); }
    expect(signOut).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toMatch(/couldn't save your latest changes/);
  });

  it('Cancel on the warning keeps you signed in', async () => {
    writeSyncMeta({ userId: 'u1', portfolioId: 'p1', revision: 1, base: DEFAULT_APP_STATE });
    saveState({ ...DEFAULT_APP_STATE, freeCash: 5 });
    await clickSignOut();
    await act(async () => { buttonNamed('Cancel')!.click(); });
    expect(dialog()).toBeNull();
    expect(signOut).not.toHaveBeenCalled();
    expect(localStorage.getItem('rebalancer-v1')).not.toBeNull();
  });
});

describe('sign out everywhere', () => {
  const onClose = vi.fn();
  async function openEverywhere() {
    await act(async () => { root.render(<SignOutDialog open everywhere onClose={onClose} />); });
    await flush();
  }
  const dialog = () => document.querySelector('[role="alertdialog"]');

  it('saves first, ends every session, and clears this browser', async () => {
    saveState({ ...DEFAULT_APP_STATE, freeCash: 5 });
    writeSyncMeta({ userId: 'u1', portfolioId: 'p1', revision: 1, base: DEFAULT_APP_STATE });
    const save = vi.fn(async () => true);
    const unregister = registerSaveBeforeSignOut(save);
    try {
      await openEverywhere();
    } finally { unregister(); }
    expect(save).toHaveBeenCalledTimes(1);
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(signOut).toHaveBeenCalledWith('global');
    expect(localStorage.getItem('rebalancer-v1')).toBeNull();
    expect(localStorage.getItem(SYNC_META_KEY)).toBeNull();
    expect(go).toHaveBeenCalled();
  });

  it('asks first when the save fails, then signs out everywhere', async () => {
    const unregister = registerSaveBeforeSignOut(async () => false);
    try {
      await openEverywhere();
    } finally { unregister(); }
    expect(signOut).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toMatch(/couldn't save your latest changes/);
    await act(async () => { buttonNamed('Sign out everywhere anyway')!.click(); });
    await flush();
    expect(signOut).toHaveBeenCalledWith('global');
    expect(go).toHaveBeenCalled();
  });

  it('a failed sign-out everywhere keeps everything, says so, and tries everywhere again', async () => {
    saveState({ ...DEFAULT_APP_STATE, freeCash: 5 });
    signOut.mockRejectedValueOnce(new Error('offline'));
    await openEverywhere();
    expect(localStorage.getItem('rebalancer-v1')).not.toBeNull();
    expect(go).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toMatch(/Couldn't sign out/);
    await act(async () => { buttonNamed('Try again')!.click(); });
    await flush();
    expect(signOut).toHaveBeenLastCalledWith('global');
    expect(localStorage.getItem('rebalancer-v1')).toBeNull();
    expect(go).toHaveBeenCalled();
  });
});

describe('localData', () => {
  it('saveBeforeSignOut: false when the save throws or takes too long; unregister restores the local check', async () => {
    let unregister = registerSaveBeforeSignOut(async () => { throw new Error('offline'); });
    expect(await saveBeforeSignOut()).toBe(false);
    unregister();
    unregister = registerSaveBeforeSignOut(() => new Promise<boolean>(() => {}));
    expect(await saveBeforeSignOut(5)).toBe(false);
    unregister();
    expect(await saveBeforeSignOut()).toBe(true); // nothing saved locally
  });

  it('hasUnsyncedLocalEdits: false with no sync data, false when equal to the base, true when different', () => {
    saveState({ ...DEFAULT_APP_STATE, freeCash: 5 });
    expect(hasUnsyncedLocalEdits()).toBe(false);
    writeSyncMeta({ userId: 'u1', portfolioId: 'p1', revision: 1, base: { ...DEFAULT_APP_STATE, freeCash: 5 } });
    expect(hasUnsyncedLocalEdits()).toBe(false);
    saveState({ ...DEFAULT_APP_STATE, freeCash: 6 });
    expect(hasUnsyncedLocalEdits()).toBe(true);
    clearLocalPortfolio();
    expect(hasUnsyncedLocalEdits()).toBe(false);
  });
});
