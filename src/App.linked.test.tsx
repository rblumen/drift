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

async function renderApp(linked: Partial<LinkedState>, status: string | null = null) {
  vi.resetModules();
  const state: LinkedState = { status: 'ready', data: null, holdings: [], times: new Map(), completeIds: new Set(), unloadedIds: new Set(), withheld: false, refresh: async () => {}, ...linked };
  vi.doMock('./sync/usePortfolioSync', () => ({
    usePortfolioSync: (o: { applyState: typeof applyState }) => { applyState = o.applyState; return ({ active: true, snapshot: status && { status, portfolioId: 'p1', householdId: 'h1', remoteVersion: 0, unsynced: false, prompt: null, lastEdited: null, errorCode: null }, schedule, chooseUpload: async () => {}, chooseReplace() {}, resolveConflict() {}, retry() {} }); },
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

const TIMES = new Map([['roth', Date.parse('2026-12-01T00:00:00Z')]]);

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
    await renderApp({ holdings: [holding], times: TIMES });
    expect(document.body.textContent).toContain('$54,321');
    // An edit saves: no synced holding may reach storage or the portfolio.
    await act(async () => applyState({ ...STATE, freeCash: 7 }));
    expect(schedule).toHaveBeenCalled();
    expect(JSON.stringify(localStorage)).not.toContain('54321');
    for (const [s] of schedule.mock.calls) expect(JSON.stringify(s)).not.toContain('54321');
    expect(JSON.stringify(localStorage)).toContain('BND');
  });

  // A position row's remove button (title "Remove"), not the account's ("Remove account").
  const inPositions = (label: RegExp) => [...document.querySelectorAll<HTMLButtonElement>('main button')]
    .find(b => label.test(`${b.getAttribute('aria-label')} ${b.title}`))!;

  it('a change to a synced account asks first and says the next sync overwrites it', async () => {
    await renderApp({ holdings: [holding, { ...holding, security_id: 's2', ticker: 'VXUS', market_value: 22 }], times: TIMES });
    await act(async () => applyState({ ...STATE, positions: [] }));
    await tab('accounts');
    const remove = inPositions(/ Remove$/);
    const saves = schedule.mock.calls.length;
    await act(async () => remove.click());
    const dialog = [...document.querySelectorAll('[role="alertdialog"]')].find(d => /Replace synced/.test(d.textContent!))!;
    expect(dialog.textContent).toMatch(/whole account.*stays linked.*next sync with newer data will overwrite/);
    expect(schedule.mock.calls.length).toBe(saves);
    const button = (t: string) => [...dialog.querySelectorAll('button')].find(b => b.textContent === t)!;
    await act(async () => button('Replace until next sync').click());
    const saved = schedule.mock.calls.at(-1)![0] as AppState;
    expect(saved.positions).toHaveLength(1);
  });

  const two: AppState = {
    ...STATE, accounts: [account, { ...account, id: 'b', name: 'B' }] as never,
    positions: [{ accountId: 'b', ticker: 'OLD', marketValue: 1 }],
  };
  const twoHoldings = [holding, { ...holding, security_id: 's2', ticker: 'VXUS', market_value: 22 }];
  const dialog = () => [...document.querySelectorAll('[role="alertdialog"]')].find(d => /ositions|aren't loaded/.test(d.querySelector('h2,h3,[id]')?.textContent ?? ''))!;
  const press = (t: string) => act(async () => { [...dialog().querySelectorAll('button')].find(b => b.textContent === t)!.click(); });

  it("another account's change from elsewhere survives a confirmation", async () => {
    await renderApp({ holdings: twoHoldings, times: TIMES });
    await act(async () => applyState(two));
    await tab('accounts');
    await act(async () => inPositions(/ Remove$/).click());
    await act(async () => applyState({ ...two, positions: [{ accountId: 'b', ticker: 'REMOTE', marketValue: 2 }] }));
    await press('Replace until next sync');
    const saved = schedule.mock.calls.at(-1)![0] as AppState;
    expect(saved.positions.filter(p => p.accountId === 'b').map(p => p.ticker)).toEqual(['REMOTE']);
    expect(saved.positions.filter(p => p.accountId === 'roth')).toHaveLength(1);
  });

  it('the same account changing while asking: nothing is applied', async () => {
    await renderApp({ holdings: twoHoldings, times: TIMES });
    await act(async () => applyState(two));
    await tab('accounts');
    await act(async () => inPositions(/ Remove$/).click());
    await act(async () => applyState({ ...two, linkedPositionOverrides: { 'roth:VXUS': { locked: true } } }));
    expect(dialog().textContent).toContain('Positions just changed');
    await press('OK');
    expect((schedule.mock.calls.at(-1)![0] as AppState).positions.filter(p => p.accountId === 'roth')).toEqual([]);
  });

  it('an account whose linked data is not loaded cannot be edited', async () => {
    await renderApp({ status: 'error', withheld: true, unloadedIds: new Set(['roth']) });
    await act(async () => applyState(STATE));
    await tab('accounts');
    await act(async () => inPositions(/ Remove$/).click());
    expect(dialog().textContent).toContain("Linked accounts aren't loaded");
  });

  it('a guest whose session ended is told to sign in', async () => {
    await renderApp({ status: 'none', withheld: true, unloadedIds: new Set(['roth']) });
    await act(async () => applyState(STATE));
    await tab('accounts');
    await act(async () => inPositions(/ Remove$/).click());
    expect(dialog().textContent).toContain('Sign in');
  });

  it.each([['synced', true, false], ['choice', true, true], ['synced', false, true]])(
    'replaced manual rows: sync %s, complete %s → rows kept %s', async (status, complete, kept) => {
      await renderApp({ holdings: [holding], times: TIMES, completeIds: new Set(complete ? ['roth'] : []) }, status);
      await act(async () => applyState({ ...STATE, freeCash: 7 }));
      const saved = schedule.mock.calls.at(-1)![0] as AppState;
      expect(saved.positions.length > 0).toBe(kept);
    });

  it('an emptied linked account does not bring its manual rows back', async () => {
    await renderApp({ times: TIMES });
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
