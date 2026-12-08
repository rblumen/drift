// @vitest-environment jsdom
//
// Linked data loads only for a signed-in portfolio, and results are withheld
// whenever they would miss linked holdings. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { LinkedData } from './linkedApi';

const getSupabase = vi.fn<() => Promise<object>>();
const fetchLinkedData = vi.fn<(c: unknown, id: string) => Promise<LinkedData>>();
vi.mock('./supabaseClient', async orig => ({ ...(await orig<object>()), getSupabase: () => getSupabase() }));
vi.mock('./linkedApi', async orig => ({
  ...(await orig<object>()), fetchLinkedData: (c: unknown, id: string) => fetchLinkedData(c, id),
}));
const navigate = vi.fn();
vi.mock('../routes', async orig => ({ ...(await orig<object>()), navigate: (...a: unknown[]) => navigate(...a) }));
const { SyncApiError } = await import('./api');
const { useLinkedData } = await import('./useLinkedData');
const { LINKED_META_KEY } = await import('./linkedMeta');
const { clearLocalPortfolio } = await import('./localData');

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const linkedTo = (accountId: string): LinkedData => ({
  accounts: [{ id: `l-${accountId}`, accountId, institution: 'Example', name: null, accountType: null, mask: null, lastSyncedAt: '2026-12-01T00:00:00Z', holdingsComplete: true }],
  holdings: [],
});
const ACCOUNTS = [{ id: 'roth' }];

let root: Root;
let latest: ReturnType<typeof useLinkedData>;
const seen: string[] = [];
function Probe(p: { id: string | null; demo?: boolean; v?: number }) {
  latest = useLinkedData({ portfolioId: p.id, remoteVersion: p.v ?? 0, isDemoMode: p.demo ?? false, accounts: ACCOUNTS });
  seen.push(`${p.id}:${latest.status}:${[...latest.times.keys()].join()}`);
  return null;
}
const render = (id: string | null, demo = false, v = 0) => act(async () => { root.render(<Probe id={id} demo={demo} v={v} />); });

beforeEach(() => {
  localStorage.clear();
  getSupabase.mockReset().mockResolvedValue({});
  navigate.mockClear();
  fetchLinkedData.mockReset();
  seen.length = 0;
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => act(async () => root.unmount()));

describe('useLinkedData', () => {
  it('guest and demo: nothing requested, nothing withheld', async () => {
    await render(null);
    expect([latest.status, latest.withheld]).toEqual(['none', false]);
    localStorage.setItem(LINKED_META_KEY, '["roth"]');
    await render('p1', true);
    expect([latest.status, latest.withheld]).toEqual(['none', false]);
    expect(getSupabase).not.toHaveBeenCalled();
  });

  it('withheld while loading, then ready; stores account IDs only', async () => {
    let done!: (d: LinkedData) => void;
    fetchLinkedData.mockReturnValue(new Promise(r => { done = r; }));
    await render('p1');
    expect([latest.status, latest.withheld]).toEqual(['loading', true]);
    await act(async () => done(linkedTo('roth')));
    expect([latest.status, latest.withheld, [...latest.times.keys()]]).toEqual(['ready', false, ['roth']]);
    expect(localStorage.getItem(LINKED_META_KEY)).toBe('["roth"]');
    clearLocalPortfolio();
    expect(localStorage.getItem(LINKED_META_KEY)).toBeNull();
  });

  it('an empty synced set never removes manual rows without asking (#335)', async () => {
    const holding = { account_id: 'roth', security_id: 's1', ticker: 'VTI', description: null, units: 1, price: 1, market_value: 1, cost_basis: null, currency: 'USD', as_of: '2026-12-01T00:00:00Z' };
    fetchLinkedData.mockResolvedValueOnce(linkedTo('roth'));
    await render('p1');
    expect([latest.status, [...latest.times.keys()], [...latest.completeIds]]).toEqual(['ready', ['roth'], []]);
    fetchLinkedData.mockResolvedValueOnce({ ...linkedTo('roth'), holdings: [holding as never] });
    await act(async () => { await latest.refresh(); });
    expect([...latest.completeIds]).toEqual(['roth']);
  });

  it('a failed first load is withheld until a retry works', async () => {
    fetchLinkedData.mockRejectedValueOnce(new Error('x')).mockResolvedValue(linkedTo('roth'));
    await render('p1');
    expect([latest.status, latest.withheld]).toEqual(['error', true]);
    await act(() => latest.refresh());
    expect([latest.status, latest.withheld]).toEqual(['ready', false]);
  });

  it('until linked data loads for this version, no account can be edited, known or not', async () => {
    let fail!: (e: Error) => void;
    fetchLinkedData.mockReturnValueOnce(new Promise((_r, j) => { fail = j; })).mockResolvedValue({ accounts: [], holdings: [] });
    await render('p1');
    expect([...latest.unloadedIds]).toEqual(['roth']);
    await act(async () => fail(new Error('x')));
    expect([latest.status, ...latest.unloadedIds]).toEqual(['error', 'roth']);
    await act(() => latest.refresh());
    expect(latest.unloadedIds.size).toBe(0);
    // Linked elsewhere since: unknown here until it loads.
    fetchLinkedData.mockRejectedValue(new Error('x'));
    await render('p1', false, 1);
    expect([...latest.unloadedIds]).toEqual(['roth']);
  });

  it('a failed refresh keeps what was loaded', async () => {
    fetchLinkedData.mockResolvedValueOnce(linkedTo('roth')).mockRejectedValue(new Error('x'));
    await render('p1');
    await act(() => latest.refresh());
    expect([latest.status, latest.withheld, [...latest.times.keys()]]).toEqual(['ready', false, ['roth']]);
  });

  it('no portfolio yet (offline start): withheld only if a current account is known to be linked', async () => {
    localStorage.setItem(LINKED_META_KEY, '["gone"]');
    await render(null);
    expect(latest.withheld).toBe(false);
    await act(async () => root.unmount());
    localStorage.setItem(LINKED_META_KEY, '["roth"]');
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await render(null);
    expect(latest.withheld).toBe(true);
  });

  it("switching portfolios never shows the other one's data, even when it answers late", async () => {
    let late!: (d: LinkedData) => void;
    fetchLinkedData.mockImplementation((_c, id) => id === 'p1' ? new Promise(r => { late = r; }) : Promise.resolve(linkedTo('two')));
    await render('p1');
    await render('p2');
    await act(async () => late(linkedTo('one')));
    expect([...latest.times.keys()]).toEqual(['two']);
    await render('p1');
    expect(seen.filter(s => s.startsWith('p1')).every(s => s === 'p1:loading:')).toBe(true);
  });

  it("another device's change withholds until linked data is read again", async () => {
    fetchLinkedData.mockResolvedValueOnce(linkedTo('roth')).mockRejectedValueOnce(new Error('x')).mockResolvedValue(linkedTo('roth'));
    await render('p1');
    await render('p1', false, 1);
    expect([latest.status, latest.withheld, [...latest.unloadedIds]]).toEqual(['error', true, ['roth']]);
    await act(() => latest.refresh());
    expect([latest.status, latest.withheld, latest.unloadedIds.size]).toEqual(['ready', false, 0]);
  });

  it.each([[true, 1], [false, 0]])('access lost (MFA needed: %s): drops the data, keeps the known IDs, withholds', async (mfa, redirects) => {
    getSupabase.mockResolvedValue({ auth: { mfa: { getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: 'aal1', nextLevel: mfa ? 'aal2' : 'aal1' }, error: null }) } } });
    fetchLinkedData.mockResolvedValueOnce(linkedTo('roth')).mockRejectedValue(new SyncApiError('portfolio_unreadable', false));
    await render('p1');
    await act(() => latest.refresh());
    expect([latest.status, latest.withheld, latest.data]).toEqual(['error', true, null]);
    expect(localStorage.getItem(LINKED_META_KEY)).toBe('["roth"]');
    expect(navigate).toHaveBeenCalledTimes(redirects);
  });

  it('a refresh asked for by an older render loads the current version', async () => {
    fetchLinkedData.mockResolvedValue(linkedTo('roth'));
    await render('p1');
    const old = latest.refresh;
    await render('p1', false, 1);
    await act(() => old());
    expect([latest.status, latest.withheld]).toEqual(['ready', false]);
  });

  it('signing out forgets the data', async () => {
    fetchLinkedData.mockResolvedValue(linkedTo('roth'));
    await render('p1');
    await render(null);
    expect([latest.data, [...latest.times.keys()]]).toEqual([null, []]);
  });
});
