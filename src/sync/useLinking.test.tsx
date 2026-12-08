// @vitest-environment jsdom
//
// Linking actions: order of steps, what happens when one fails, and that guests and
// previews do nothing. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_APP_STATE } from '../store';
import type { AppState } from '../ingest/schema';
import type { LinkedState } from './useLinkedData';
import type { OwnAccount } from './linkedApi';

const api = {
  listConnections: vi.fn(), fetchOwnAccounts: vi.fn(), syncNow: vi.fn(), connectUrl: vi.fn(),
  removeConnection: vi.fn(), assignAccount: vi.fn(), unassignAccount: vi.fn(),
};
vi.mock('./linkedApi', async orig => ({
  ...(await orig<object>()),
  ...Object.fromEntries(Object.keys(api).map(k => [k, (...a: unknown[]) => api[k as keyof typeof api](...a)])),
}));
const getSupabase = vi.fn(async () => ({}));
vi.mock('./supabaseClient', async orig => ({ ...(await orig<object>()), getSupabase: () => getSupabase() }));

const { SyncApiError } = await import('./api');
const { useLinking } = await import('./useLinking');

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const OK_RUN = { run: { id: 1, status: 'ok', error_code: null, accounts_total: 1, accounts_synced: 1, accounts_deferred: 0, accounts_incomplete: 0 }, accounts: [] };
const own = (o: Partial<OwnAccount> = {}): OwnAccount => ({
  id: 'l1', loginId: 'c1', institution: 'Example', name: null, accountType: null, mask: null,
  lastSyncedAt: new Date().toISOString(), holdingsComplete: true, portfolioId: 'p1', ...o,
});
const steps: string[] = [];
let saved: AppState | null = null;
const refresh = vi.fn(async () => { steps.push('refresh'); });
const defaultSave = async (build: (s: AppState) => AppState, m: Record<string, string | null>) => {
  steps.push(`save ${JSON.stringify(m)}`);
  saved = build({ ...DEFAULT_APP_STATE, accounts: [{ id: 'roth', name: 'R', institution: 'X', type: 'ROTH_IRA' }] });
};
const saveMapped = vi.fn(defaultSave);
const linked = (over: Partial<LinkedState> = {}): LinkedState => ({
  status: 'ready', holdings: [], times: new Map(), completeIds: new Set(), unloadedIds: new Set(), withheld: false, refresh,
  data: { accounts: ['l1', 'l2'].map(id => ({
    id, accountId: 'roth', institution: 'Example', name: null, accountType: null, mask: null, lastSyncedAt: '2026-12-01T00:00:00Z', holdingsComplete: true,
  })), holdings: [] },
  ...over,
});

let root: Root;
let latest: ReturnType<typeof useLinking>;
interface P { userId?: string | null; portfolioId?: string | null; autoSync?: boolean; returned?: boolean }
function Probe(p: P) {
  latest = useLinking({
    userId: p.userId === undefined ? 'u1' : p.userId, portfolioId: p.portfolioId === undefined ? 'p1' : p.portfolioId,
    householdId: 'h1', linked: linked(), shown: [{ accountId: 'roth', ticker: 'VOO', marketValue: 5 }],
    autoSync: p.autoSync ?? true, returned: p.returned ?? false, saveMapped,
  });
  return null;
}
const render = (p: P = {}) => act(async () => { root.render(<Probe {...p} />); });

beforeEach(() => {
  localStorage.clear();
  steps.length = 0;
  saved = null;
  for (const [k, f] of Object.entries(api)) f.mockReset().mockImplementation(async (_c: unknown, a?: unknown) => { steps.push(`${k} ${a ?? ''}`.trim()); });
  api.listConnections.mockResolvedValue([{ id: 'c1', institution: 'Example', status: 'ok' }]);
  api.fetchOwnAccounts.mockResolvedValue([own()]);
  api.syncNow.mockResolvedValue(OK_RUN);
  saveMapped.mockClear();
  saveMapped.mockImplementation(defaultSave);
  getSupabase.mockClear();
  refresh.mockClear();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => act(async () => root.unmount()));

describe('useLinking', () => {
  it('guests and no portfolio: nothing requested', async () => {
    await render({ userId: null });
    await render({ portfolioId: null });
    expect(getSupabase).not.toHaveBeenCalled();
    expect(latest.available).toBe(false);
  });

  it('where linking is not available the screen stays hidden and nothing syncs', async () => {
    api.listConnections.mockRejectedValue(new SyncApiError('linking_unavailable', false));
    await render({ returned: true });
    expect([latest.available, latest.message]).toEqual([false, null]);
    expect(api.syncNow).not.toHaveBeenCalled();
  });

  it('fresh accounts: no automatic sync', async () => {
    await render();
    expect(latest.available).toBe(true);
    expect(api.syncNow).not.toHaveBeenCalled();
  });

  it('old accounts: one automatic sync, not again within the hour', async () => {
    api.fetchOwnAccounts.mockResolvedValue([own({ lastSyncedAt: '2026-01-01T00:00:00Z' })]);
    await render();
    expect(api.syncNow).toHaveBeenCalledTimes(1);
    expect(api.syncNow.mock.calls[0].slice(1)).toEqual(['auto_on_open', 'p1']);
    await act(async () => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await render();
    expect(api.syncNow).toHaveBeenCalledTimes(1);
  });

  it('an automatic sync that fails (offline, a server error) is tried again on the next open (#336)', async () => {
    api.fetchOwnAccounts.mockResolvedValue([own({ lastSyncedAt: '2026-01-01T00:00:00Z' })]);
    api.syncNow.mockRejectedValueOnce(new SyncApiError('network', true));
    await render();
    expect(api.syncNow).toHaveBeenCalledTimes(1);
    expect(latest.message?.tone).toBe('warn');
    await act(async () => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await render();
    expect(api.syncNow).toHaveBeenCalledTimes(2);
    // That one worked: not again within the hour.
    await act(async () => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await render();
    expect(api.syncNow).toHaveBeenCalledTimes(2);
  });

  it('an automatic sync the server refuses as too soon after the last one says nothing', async () => {
    api.fetchOwnAccounts.mockResolvedValue([own({ lastSyncedAt: '2026-01-01T00:00:00Z' })]);
    api.syncNow.mockRejectedValue(new SyncApiError('sync_cooldown', true));
    await render();
    expect(api.syncNow).toHaveBeenCalledTimes(1);
    expect(latest.message).toBeNull();
    expect(latest.busy).toBeNull();
  });

  it('a manual sync too soon after the last one says to wait a minute', async () => {
    api.syncNow.mockRejectedValue(new SyncApiError('sync_cooldown', true));
    await render();
    await act(async () => { await latest.sync(); });
    expect(latest.message).toEqual({ text: 'You synced a moment ago. Try again in a minute.', tone: 'warn' });
  });

  it('a sync that worked is good news; a partial or failed one warns (#315)', async () => {
    await render();
    await act(async () => { await latest.sync(); });
    expect(latest.message).toEqual({ text: 'Synced 1 of 1 account.', tone: 'ok' });
    api.syncNow.mockResolvedValue({ ...OK_RUN, run: { ...OK_RUN.run, status: 'partial', error_code: 'time_budget', accounts_total: 3 } });
    await act(async () => { await latest.sync(); });
    expect(latest.message).toEqual({ text: 'Synced 1 of 3 accounts. Some accounts will sync next time.', tone: 'warn' });
    api.syncNow.mockResolvedValue({ ...OK_RUN, run: { ...OK_RUN.run, status: 'error', error_code: 'needs_reauth', accounts_synced: 0 } });
    await act(async () => { await latest.sync(); });
    expect(latest.message).toEqual({ text: 'Synced 0 of 1 account. A connection needs to be reconnected.', tone: 'warn' });
  });

  it('on demand only: never automatic, but back from the portal it syncs once', async () => {
    api.fetchOwnAccounts.mockResolvedValue([own({ lastSyncedAt: null })]);
    await render({ autoSync: false });
    expect(api.syncNow).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await render({ autoSync: false, returned: true });
    await render({ autoSync: false, returned: true, portfolioId: 'p2' });
    expect(api.syncNow.mock.calls.map(c => c[1])).toEqual(['manual']);
  });

  it('linking assigns first, then saves the mapping with the portfolio, then reloads', async () => {
    await render();
    await act(async () => { await latest.use({ id: 'l1', portfolioId: null }, { kind: 'existing', accountId: 'roth' }); });
    expect(steps).toEqual(['assignAccount l1', 'save {"l1":"roth"}', 'refresh']);
    await act(async () => { await latest.use({ id: 'l1', portfolioId: 'p1' }, { kind: 'existing', accountId: 'roth' }); });
    expect(steps.filter(s => s.startsWith('assign'))).toHaveLength(1);
  });

  it('unlinking keeps the rows and unmaps every source before unassigning any', async () => {
    await render();
    await act(async () => { await latest.unlink(['roth'], 'keep'); });
    expect(steps).toEqual(['save {"l1":null,"l2":null}', 'unassignAccount l1', 'unassignAccount l2', 'refresh']);
    expect(saved!.positions).toEqual([{ accountId: 'roth', ticker: 'VOO', marketValue: 5 }]);
  });

  it('a save that fails stops there: nothing is unassigned or removed', async () => {
    await render();
    saveMapped.mockRejectedValue(new SyncApiError('not_synced', true));
    await act(async () => { expect(await latest.unlink(['roth'], 'remove')).toBe(false); });
    await act(async () => { expect(await latest.remove('c1', ['roth'], 'keep')).toBe(false); });
    expect(steps.filter(s => /unassign|removeConnection/.test(s))).toEqual([]);
    expect(latest.message).toMatchObject({ tone: 'warn', text: expect.stringContaining("aren't saved yet") });
  });

  it('removing one connection leaves an account another connection feeds linked, and unchanged', async () => {
    api.fetchOwnAccounts.mockResolvedValue([own({ id: 'l1', loginId: 'c1' }), own({ id: 'l2', loginId: 'c2' })]);
    await render();
    for (const mode of ['keep', 'remove'] as const) {
      steps.length = 0;
      await act(async () => { await latest.remove('c1', ['roth'], mode); });
      expect(steps[0]).toBe('save {"l1":null}');
      expect(saved!.accounts.map(a => a.id)).toEqual(['roth']);
      expect(saved!.positions).toEqual([]);
    }
  });

  it('removing unlinks first, then deletes the connection, and says to wait', async () => {
    await render();
    await act(async () => { await latest.remove('c1', ['roth'], 'keep'); });
    expect(steps.map(s => s.split(' ')[0])).toEqual(['save', 'removeConnection', 'refresh']);
    expect(latest.message!.text).toMatch(/up to a day.*wait before linking the same brokerage/);
  });

  it('a delete that fails after the unlink says the accounts are unlinked and the connection is still live (#314)', async () => {
    await render();
    api.removeConnection.mockRejectedValue(new SyncApiError('snaptrade_unavailable', true));
    await act(async () => { expect(await latest.remove('c1', ['roth'], 'keep')).toBe(false); });
    expect(steps.map(s => s.split(' ')[0])).toEqual(['save', 'refresh']);
    expect(latest.message).toEqual({
      tone: 'warn',
      text: "The accounts were unlinked, but the connection wasn't removed: Drift can still read it. SnapTrade isn't responding. Try again later. Press Remove again to finish.",
    });
    // Nothing left to unlink: removing again only deletes the connection.
    api.removeConnection.mockImplementation(async () => { steps.push('removeConnection'); });
    steps.length = 0;
    await act(async () => { expect(await latest.remove('c1', [], 'keep')).toBe(true); });
    expect(steps).toEqual(['removeConnection', 'refresh']);
  });

  it('a delete that fails with nothing unlinked says only why', async () => {
    await render();
    api.removeConnection.mockRejectedValue(new SyncApiError('snaptrade_unavailable', true));
    await act(async () => { expect(await latest.remove('c1', [], 'keep')).toBe(false); });
    expect(latest.message).toEqual({ tone: 'warn', text: "SnapTrade isn't responding. Try again later." });
  });

  it('a done action is not reported as failed when reloading the list fails', async () => {
    await render();
    api.listConnections.mockRejectedValue(new SyncApiError('network', true));
    await act(async () => { expect(await latest.stopUsing('l1')).toBe(true); });
    expect(latest.message).toBeNull();
  });

  it('one action at a time', async () => {
    await render();
    let finish!: () => void;
    api.syncNow.mockReturnValue(new Promise(r => { finish = () => r(OK_RUN); }));
    let first!: Promise<void>;
    await act(async () => { first = latest.sync(); });
    await act(async () => { expect(await latest.stopUsing('l1')).toBe(false); });
    await act(async () => { finish(); await first; });
    expect(api.unassignAccount).not.toHaveBeenCalled();
  });
});
