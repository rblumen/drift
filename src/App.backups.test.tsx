// @vitest-environment jsdom
//
// Issue #313: the 5-minute backup writer must not fill the 3-slot ring with
// identical copies while idle, nor with the empty default state after a failed
// load. Synthetic data only.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { buildState, saveState } from './store';
import { DEFAULT_STRATEGY } from './engine/strategy';
import './App';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const BACKUP_KEY = 'rebalancer-v1-backups';
const ring = () => JSON.parse(localStorage.getItem(BACKUP_KEY) ?? '[]') as { ts: number; state: unknown }[];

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
  vi.useRealTimers();
});

describe('issue #313: the 5-minute backup', () => {
  it('15 idle minutes write one backup, not three copies', async () => {
    saveState(buildState({ accounts: [{ id: 'a1', name: 'Sample', institution: 'X', type: 'TAXABLE' }], positions: [{ accountId: 'a1', ticker: 'VTI', marketValue: 100 }], strategy: DEFAULT_STRATEGY, tickerOverrides: {} }));
    vi.useFakeTimers();
    await renderApp();
    await act(async () => { vi.advanceTimersByTime(15 * 60 * 1000 + 1_000); });
    expect(ring()).toHaveLength(1);
  });

  it('a session on defaults after a failed load leaves the old backups alone', async () => {
    // Backups this version can't read (say, written by a newer one): the app starts
    // on defaults, and those backups must stay for a version that can.
    const old = [1, 2, 3].map(ts => ({ ts, state: { version: 99 } }));
    localStorage.setItem(BACKUP_KEY, JSON.stringify(old));
    localStorage.setItem('rebalancer-v1', '{ not valid json }');
    vi.useFakeTimers();
    await renderApp();
    await act(async () => { vi.advanceTimersByTime(15 * 60 * 1000 + 1_000); });
    expect(ring()).toEqual(old);
  });
});
