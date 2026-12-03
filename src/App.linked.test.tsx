// @vitest-environment jsdom
//
// The engine runs on composed positions, synced holdings are never saved, and
// Results waits for linked accounts. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_APP_STATE } from './store';
import type { AppState } from './ingest/schema';
import type { LinkedState } from './sync/useLinkedData';
import './App';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const schedule = vi.fn();
let applyState: (s: AppState) => void;
let root: Root;
const account = { id: 'roth', name: 'Roth', institution: 'Example', type: 'ROTH_IRA' };

async function renderApp(linked: Partial<LinkedState>) {
  vi.resetModules();
  const state: LinkedState = { status: 'ready', data: null, holdings: [], linkedIds: [], withheld: false, refresh: async () => {}, ...linked };
  vi.doMock('./sync/usePortfolioSync', () => ({
    usePortfolioSync: (o: { applyState: typeof applyState }) => { applyState = o.applyState; return ({ active: true, snapshot: null, schedule, chooseUpload: async () => {}, chooseReplace() {}, resolveConflict() {}, retry() {} }); },
  }));
  vi.doMock('./sync/useLinkedData', () => ({ useLinkedData: () => state }));
  const { default: App } = await import('./App');
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => { root.render(<App />); });
}

const holding = {
  linked_account_id: 'l1', account_id: 'roth', security_id: 's1', ticker: 'VTI', figi: null, kind: 'etf',
  cusip: null, description: null, units: 1, market_value: 54321, cost_basis: null, as_of: '2026-12-01T00:00:00Z',
};

const STATE: AppState = {
  ...DEFAULT_APP_STATE, accounts: [account as never],
  positions: [{ accountId: 'roth', ticker: 'BND', marketValue: 11 }],
};

beforeEach(async () => {
  localStorage.clear();
  schedule.mockClear();
  const { saveState } = await import('./store');
  saveState(STATE);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.doUnmock('./sync/usePortfolioSync');
  vi.doUnmock('./sync/useLinkedData');
});

const tab = (id: string) => act(async () => { document.getElementById(`tab-${id}`)!.click(); });

describe('App with linked accounts', { timeout: 30_000 }, () => {
  it('totals use linked holdings instead of the old manual rows, which are kept but not replaced', async () => {
    await renderApp({ holdings: [holding], linkedIds: ['roth'] });
    expect(document.body.textContent).toContain('$54,321');
    // An edit saves: no synced holding may reach storage or the portfolio.
    await act(async () => applyState({ ...STATE, freeCash: 7 }));
    expect(schedule).toHaveBeenCalled();
    expect(JSON.stringify(localStorage)).not.toContain('54321');
    for (const [s] of schedule.mock.calls) expect(JSON.stringify(s)).not.toContain('54321');
    expect(JSON.stringify(localStorage)).toContain('BND');
  });

  it('an emptied linked account does not bring its manual rows back', async () => {
    await renderApp({ linkedIds: ['roth'] });
    expect(document.getElementById('tab-results')).not.toBeNull();
    expect(document.body.textContent).not.toContain('$11');
  });

  it('withheld: says so, shows no trades and no Results', async () => {
    await renderApp({ status: 'error', withheld: true });
    expect(document.body.textContent).toContain("Couldn't load linked accounts");
    await tab('results');
    expect(document.body.textContent).toContain('Results needs your linked accounts');
  });
});
