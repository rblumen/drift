// @vitest-environment jsdom
//
// #323 (an unreadable save is kept aside and the user is told) and #332 (a save from
// another tab pauses this tab's autosave and asks). Synthetic data only.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act } from 'react';
import { buildState, saveState } from './store';
import { DEFAULT_STRATEGY } from './engine/strategy';
import { mount, container } from './testkit/render';

async function renderApp(): Promise<void> {
  const { default: App } = await import('./App');
  await mount(<App />);
}

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe('#323: unreadable saved state', () => {
  it('keeps a copy of a future-version save and shows a banner', async () => {
    const future = JSON.stringify({ version: 99, accounts: [] });
    localStorage.setItem('rebalancer-v1', future);
    await renderApp();
    expect(container.textContent).toContain('UNREADABLE SAVE');
    expect(localStorage.getItem('rebalancer-v1-unreadable')).toBe(future);
  });

  it('shows no banner for a readable save', async () => {
    const { saveState: save, buildState: build } = await import('./store');
    save(build({ accounts: [{ id: 'a1', name: 'Sample', institution: 'X', type: 'TAXABLE' }], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {} }));
    await renderApp();
    expect(container.textContent).not.toContain('UNREADABLE SAVE');
  });
});

describe('#332: a save from another tab', () => {
  const acct = (id: string, name: string) => ({ id, name, institution: 'X', type: 'TAXABLE' as const });
  const stateWith = (...accounts: ReturnType<typeof acct>[]) =>
    buildState({ accounts, positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {} });

  /** Another tab writes; storage events fire only in the other tabs. */
  async function otherTabSaves(state: ReturnType<typeof stateWith>, rev: string) {
    localStorage.setItem('rebalancer-v1', JSON.stringify(state));
    localStorage.setItem('rebalancer-v1-rev', rev);
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'rebalancer-v1' })); });
  }

  it('takes the save from the other tab quietly when this tab has nothing unsaved', async () => {
    saveState(stateWith(acct('a1', 'Sample')));
    await renderApp();
    await otherTabSaves(stateWith(acct('a2', 'Other')), 'other-tab');
    expect(container.textContent).not.toContain('OUT OF DATE');
    // The tab now works from the other tab's state and has not written over it.
    expect(JSON.parse(localStorage.getItem('rebalancer-v1')!).accounts.map((a: { name: string }) => a.name)).toEqual(['Other']);
    expect(localStorage.getItem('rebalancer-v1-rev')).toBe('other-tab');

    // And it keeps following: a second save from the other tab is taken too.
    await otherTabSaves(stateWith(acct('a2', 'Other'), acct('a3', 'Third')), 'other-tab-2');
    expect(container.textContent).not.toContain('OUT OF DATE');
    expect(localStorage.getItem('rebalancer-v1-rev')).toBe('other-tab-2');
  });

  it('shows the banner when the other tab cleared or wrote something unreadable', async () => {
    saveState(stateWith(acct('a1', 'Sample')));
    await renderApp();
    localStorage.setItem('rebalancer-v1', '{not json');
    localStorage.setItem('rebalancer-v1-rev', 'other-tab');
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'rebalancer-v1' })); });
    expect(container.textContent).toContain('OUT OF DATE');
  });

  it('opening the app does not re-save unchanged state, so other tabs are not disturbed', async () => {
    saveState(buildState({ accounts: [{ id: 'a1', name: 'Sample', institution: 'X', type: 'TAXABLE' }], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {} }));
    const rev = localStorage.getItem('rebalancer-v1-rev');
    await renderApp();
    expect(localStorage.getItem('rebalancer-v1-rev')).toBe(rev);
  });

  it('shows no banner when the other tab saved what this tab already has', async () => {
    saveState(buildState({ accounts: [{ id: 'a1', name: 'Sample', institution: 'X', type: 'TAXABLE' }], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {} }));
    await renderApp();
    localStorage.setItem('rebalancer-v1-rev', 'other-tab');
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'rebalancer-v1-rev' })); });
    expect(container.textContent).not.toContain('OUT OF DATE');
  });
});
