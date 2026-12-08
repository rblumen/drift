// @vitest-environment jsdom
//
// #323 (an unreadable save is kept aside and the user is told) and #332 (a save from
// another tab pauses this tab's autosave and asks). Synthetic data only.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { buildState, saveState } from './store';
import { DEFAULT_STRATEGY } from './engine/strategy';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root | null = null;

async function renderApp(): Promise<void> {
  const { default: App } = await import('./App');
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => { root!.render(<App />); });
}

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

afterEach(async () => {
  if (root) { await act(async () => { root!.unmount(); }); root = null; }
  container?.remove();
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
  it('shows the out-of-date banner when another tab saves something different', async () => {
    saveState(buildState({ accounts: [{ id: 'a1', name: 'Sample', institution: 'X', type: 'TAXABLE' }], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {} }));
    await renderApp();
    expect(container.textContent).not.toContain('OUT OF DATE');
    // Another tab writes; storage events fire only in the other tabs.
    localStorage.setItem('rebalancer-v1', JSON.stringify(
      buildState({ accounts: [{ id: 'a2', name: 'Other', institution: 'X', type: 'TAXABLE' }], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {} }),
    ));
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
