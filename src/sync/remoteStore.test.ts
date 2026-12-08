// RemoteStore against a mocked Supabase client (spec-account-linking §9:
// "remoteStore save/conflict/retry with a mocked Supabase client", "offline
// queue replay"). Synthetic data only.

import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_STRATEGY } from '../engine/strategy';
import type { AppState } from '../ingest/schema';
import { DEFAULT_APP_STATE } from '../store';
import { FakeSupabase, settle } from './testkit/fakeSupabase';
import { makeDevice } from './testkit/device';
import { isMeaningful } from './remoteStore';
import type { SyncMeta } from './syncMeta';

const ALEX = 'a0000000-0000-4000-8000-000000000001';
const SAM = 'a0000000-0000-4000-8000-000000000002';
const VIC = 'a0000000-0000-4000-8000-000000000003';

const LOCAL: AppState = {
  ...DEFAULT_APP_STATE,
  accounts: [{ id: 'acct-1', name: 'Joint Brokerage', institution: 'Brokerage A', type: 'TAXABLE', ownerPersonIds: ['p-local-1', 'p-local-2'] }],
  positions: [{ accountId: 'acct-1', ticker: 'TEST1', marketValue: 1000 }],
  people: [{ id: 'p-local-1', name: 'Alex' }, { id: 'p-local-2', name: 'Kid' }],
};
const REMOTE: AppState = {
  ...DEFAULT_APP_STATE,
  accounts: [{ id: 'acct-9', name: 'Roth IRA', institution: 'Brokerage B', type: 'ROTH_IRA' }],
};

function personal(server: FakeSupabase, userId = ALEX, name = 'Alex') {
  return server.addHousehold([{ userId, role: 'owner', name }]);
}

const known = (portfolioId: string, base: AppState, revision = 0, userId = ALEX): SyncMeta =>
  ({ userId, portfolioId, revision, base });

describe('first sign-in (spec §5.3)', () => {
  it('no portfolio and nothing local: creates an empty one without asking', async () => {
    const server = new FakeSupabase();
    const h = personal(server);
    const d = makeDevice(server, ALEX, DEFAULT_APP_STATE);
    await d.store.start();
    const rows = [...server.portfolios.values()];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ household_id: h, revision: 0 });
    expect(d.store.getSnapshot()).toMatchObject({ status: 'synced', prompt: null, unsynced: false });
    expect(d.meta()).toMatchObject({ userId: ALEX, portfolioId: rows[0].id, revision: 0 });
  });

  it('no portfolio and a local one: offers the upload, and uploads it with people as household_people', async () => {
    const server = new FakeSupabase();
    const h = personal(server);
    const d = makeDevice(server, ALEX, LOCAL);
    await d.store.start();
    expect(server.portfolios.size).toBe(0);
    expect(d.store.getSnapshot()).toMatchObject({ status: 'choice', prompt: { kind: 'upload' }, unsynced: true });

    await d.store.chooseUpload('upload');
    const [row] = [...server.portfolios.values()];
    const stored = row.state as AppState;
    // "Alex" matches the person the sign-up trigger made; "Kid" is added.
    const people = server.people.filter(p => p.household_id === h);
    expect(people.map(p => p.name).sort()).toEqual(['Alex', 'Kid']);
    const alex = people.find(p => p.name === 'Alex')!;
    const kid = people.find(p => p.name === 'Kid')!;
    expect(stored.people).toEqual([{ id: alex.id, name: 'Alex' }, { id: kid.id, name: 'Kid' }]);
    expect(stored.accounts[0].ownerPersonIds).toEqual([alex.id, kid.id]);
    expect(stored.positions).toEqual(LOCAL.positions);
    // The app shows the uploaded version (new person IDs).
    expect(d.state()).toEqual(stored);
    expect(d.store.getSnapshot()).toMatchObject({ status: 'synced', prompt: null });
  });

  it('"Start empty" backs up the local portfolio first', async () => {
    const server = new FakeSupabase();
    personal(server);
    const d = makeDevice(server, ALEX, LOCAL);
    await d.store.start();
    await d.store.chooseUpload('empty');
    expect(d.backups).toEqual([LOCAL]);
    expect(d.state()).toEqual(DEFAULT_APP_STATE);
    expect([...server.portfolios.values()][0].state).toEqual(DEFAULT_APP_STATE);
  });

  it('remote exists and this browser is empty: loads it without asking', async () => {
    const server = new FakeSupabase();
    server.addPortfolio(personal(server), REMOTE, ALEX);
    const d = makeDevice(server, ALEX, DEFAULT_APP_STATE);
    await d.store.start();
    expect(d.state()).toEqual(REMOTE);
    expect(d.store.getSnapshot()).toMatchObject({ status: 'synced', prompt: null });
  });

  it('remote exists and this browser has a different portfolio: asks; the synced one wins by default', async () => {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), REMOTE, ALEX);
    const d = makeDevice(server, ALEX, LOCAL);
    await d.store.start();
    expect(d.store.getSnapshot().prompt).toMatchObject({ kind: 'replace' });
    expect(d.state()).toEqual(LOCAL); // nothing replaced before the answer

    await d.store.chooseReplace('remote');
    expect(d.state()).toEqual(REMOTE);
    expect(d.backups).toEqual([LOCAL]);
    expect(server.stateOf(pid)).toEqual(REMOTE);
  });

  it('…or replaces the synced one with this browser\'s, backing up the synced one', async () => {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), REMOTE, ALEX);
    const d = makeDevice(server, ALEX, LOCAL);
    await d.store.start();
    await d.store.chooseReplace('local');
    await settle();
    expect(server.stateOf(pid)).toEqual(LOCAL);
    expect(d.backups).toEqual([REMOTE]);
    expect(d.store.getSnapshot()).toMatchObject({ status: 'synced' });
  });

  it("never offers to upload another user's cached portfolio (shared browser)", async () => {
    const server = new FakeSupabase();
    personal(server);
    const d = makeDevice(server, ALEX, LOCAL, { syncMeta: known('c-other', LOCAL, 3, SAM) });
    await d.store.start();
    expect(d.store.getSnapshot().prompt).toBeNull();
    // The other user's copy is dropped, never kept in this user's backups (#318).
    expect(d.backups).toEqual([]);
    expect(d.dropped).toBe(1);
    expect(d.state()).toEqual(DEFAULT_APP_STATE);
    expect([...server.portfolios.values()][0].state).toEqual(DEFAULT_APP_STATE);
  });

  it("another user's cached copy is replaced by this user's portfolio, not backed up (#318)", async () => {
    const server = new FakeSupabase();
    server.addPortfolio(personal(server), REMOTE, ALEX);
    const d = makeDevice(server, ALEX, LOCAL, { syncMeta: known('c-other', LOCAL, 3, SAM) });
    await d.store.start();
    expect(d.store.getSnapshot().prompt).toBeNull();
    expect(d.backups).toEqual([]);
    expect(d.dropped).toBe(1);
    expect(d.state()).toEqual(REMOTE);
    expect(d.meta()).toMatchObject({ userId: ALEX });
  });

  it("the same user's cache is never dropped", async () => {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), REMOTE, ALEX);
    const d = makeDevice(server, ALEX, REMOTE, { syncMeta: known(pid, REMOTE) });
    await d.store.start();
    expect(d.dropped).toBe(0);
  });

  it('a remote state this build cannot read is never overwritten', async () => {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), { version: 2, somethingNew: true }, ALEX);
    const d = makeDevice(server, ALEX, LOCAL);
    await d.store.start();
    d.edit(s => ({ ...s, freeCash: 10 }));
    await d.store.flushNow();
    expect(server.stateOf(pid)).toEqual({ version: 2, somethingNew: true });
    expect(d.store.getSnapshot()).toMatchObject({ status: 'error', errorCode: 'unreadable_remote_state' });
  });

  it('isMeaningful: only the untouched default counts as empty', () => {
    expect(isMeaningful(DEFAULT_APP_STATE)).toBe(false);
    expect(isMeaningful({ ...DEFAULT_APP_STATE, freeCash: 1 })).toBe(true);
  });
});

describe('saveMapped', () => {
  const setup = async (o: object = {}) => {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), LOCAL, ALEX);
    const d = makeDevice(server, ALEX, LOCAL, { syncMeta: known(pid, LOCAL, 0), ...o });
    await d.store.start();
    await settle();
    return { server, pid, d };
  };
  const cash = (n: number) => (s: AppState): AppState => ({ ...s, freeCash: n });

  it('saves state and mappings in one call, then shows it and raises remoteVersion', async () => {
    const { server, pid, d } = await setup();
    const before = d.store.getSnapshot().remoteVersion;
    await d.store.saveMapped(cash(5), { l1: 'roth', l2: null });
    expect(server.stateOf(pid)).toMatchObject({ freeCash: 5 });
    expect(server.mappings).toEqual({ l1: 'roth', l2: null });
    expect(d.state().freeCash).toBe(5);
    expect(d.store.getSnapshot()).toMatchObject({ status: 'synced', remoteVersion: before + 1 });
    expect(server.portfolios.get(pid)!.revision).toBe(1);
  });

  it('waiting edits are saved first', async () => {
    const { server, pid, d } = await setup();
    d.edit(s => ({ ...s, plannedWithdrawal: 3 }));
    await d.store.saveMapped(cash(5), { l1: 'roth' });
    expect(server.stateOf(pid)).toMatchObject({ freeCash: 5, plannedWithdrawal: 3 });
  });

  it.each([false, true])('another device saved first: applied on top of it (app catches up later: %s)', async applyLater => {
    const { server, pid, d } = await setup({ applyLater });
    server.serverSave(pid, { ...LOCAL, plannedWithdrawal: 9 }, ALEX);
    await d.store.saveMapped(cash(5), { l1: 'roth' });
    expect(server.stateOf(pid)).toMatchObject({ freeCash: 5, plannedWithdrawal: 9 });
    await settle();
    expect(d.state()).toMatchObject({ freeCash: 5, plannedWithdrawal: 9 });
    expect(server.mappings).toEqual({ l1: 'roth' });
  });

  it('backs up the portfolio first', async () => {
    const { d } = await setup();
    await d.store.saveMapped(cash(5), { l1: 'roth' });
    expect(d.backups.at(-1)).toEqual(LOCAL);
  });

  it('a change to the same part made while saving is asked about, not dropped', async () => {
    const { server, pid, d } = await setup();
    const saving = d.store.saveMapped(s => ({ ...s, positions: [] }), { l1: 'roth' });
    d.edit(s => ({ ...s, positions: [...s.positions, { accountId: 'x', ticker: 'NEW', marketValue: 1 }] }));
    await saving;
    await settle();
    expect(d.store.getSnapshot().prompt).toMatchObject({ kind: 'conflict', sections: ['positions'] });
    expect(d.state().positions.map(p => p.ticker)).toContain('NEW');
    expect(server.stateOf(pid)).toMatchObject({ positions: [] });
  });

  it('an edit made while saving survives', async () => {
    const { server, pid, d } = await setup();
    const saving = d.store.saveMapped(cash(5), { l1: 'roth' });
    d.edit(s => ({ ...s, tickerOverrides: { ZZZ: 'CASH' } }));
    await saving;
    await d.store.flushNow();
    await settle();
    expect(server.stateOf(pid)).toMatchObject({ freeCash: 5, tickerOverrides: { ZZZ: 'CASH' } });
    expect(d.state()).toMatchObject({ freeCash: 5, tickerOverrides: { ZZZ: 'CASH' } });
  });

  it('offline: nothing is shown or mapped, and it throws', async () => {
    const { server, d } = await setup();
    d.net.offline = true;
    await expect(d.store.saveMapped(cash(5), { l1: 'roth' })).rejects.toMatchObject({ transient: true });
    expect(d.state().freeCash).toBe(LOCAL.freeCash);
    expect(server.mappings).toEqual({});
  });

  it('unsaved edits that cannot be saved: refused', async () => {
    const { server, d } = await setup();
    d.net.offline = true;
    d.edit(s => ({ ...s, plannedWithdrawal: 3 }));
    await d.store.flushNow();
    await expect(d.store.saveMapped(cash(5), { l1: 'roth' })).rejects.toBeInstanceOf(Error);
    expect(server.mappings).toEqual({});
  });
});

describe('returning device', () => {
  it('no local edits since the last sync: a newer remote loads silently', async () => {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), LOCAL, ALEX);
    server.serverSave(pid, REMOTE, ALEX);
    const d = makeDevice(server, ALEX, LOCAL, { syncMeta: known(pid, LOCAL, 0) });
    await d.store.start();
    expect(d.state()).toEqual(REMOTE);
    expect(d.store.getSnapshot().prompt).toBeNull();
    expect(d.meta()).toMatchObject({ revision: 1 });
  });

  it("another device's save raises remoteVersion before its state shows; this device's own saves don't", async () => {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), LOCAL, ALEX);
    const d = makeDevice(server, ALEX, LOCAL, { syncMeta: known(pid, LOCAL, 0) });
    await d.store.start();
    const start = d.store.getSnapshot().remoteVersion;
    d.edit(x => ({ ...x, freeCash: 1 }));
    await d.store.flushNow();
    await settle();
    expect(d.store.getSnapshot().remoteVersion).toBe(start);
    const shownAt: unknown[] = [];
    d.store.subscribe(() => { if (d.store.getSnapshot().remoteVersion > start) shownAt.push(d.state().freeCash); });
    server.serverSave(pid, REMOTE, ALEX);
    await settle();
    await d.store.refresh();
    expect(d.state()).toEqual(REMOTE);
    expect(d.store.getSnapshot().remoteVersion).toBe(start + 1);
    expect(shownAt[0]).toBe(1);
  });

  it('edits made before a reload (offline queue) are saved on start, merged with a newer remote', async () => {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), LOCAL, ALEX);
    server.serverSave(pid, { ...LOCAL, tickerOverrides: { TEST1: 'US_LARGE_CAP' } }, ALEX);
    const editedHere = { ...LOCAL, freeCash: 500 };
    const d = makeDevice(server, ALEX, editedHere, { syncMeta: known(pid, LOCAL, 0) });
    await d.store.start();
    await settle();
    expect(server.stateOf(pid)).toEqual({ ...LOCAL, freeCash: 500, tickerOverrides: { TEST1: 'US_LARGE_CAP' } });
    expect(server.portfolios.get(pid)!.revision).toBe(2);
    expect(d.store.getSnapshot()).toMatchObject({ status: 'synced', unsynced: false });
  });
});

describe('saving (spec §5.4)', () => {
  async function ready(state: AppState = LOCAL, opts = {}) {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), state, ALEX);
    const d = makeDevice(server, ALEX, state, { syncMeta: known(pid, state, 0), ...opts });
    await d.store.start();
    return { server, pid, d };
  }

  it('saves with the seen revision and tracks the new one', async () => {
    const { server, pid, d } = await ready();
    d.edit(s => ({ ...s, freeCash: 100 }));
    expect(d.store.getSnapshot()).toMatchObject({ status: 'pending', unsynced: true });
    await d.store.flushNow();
    expect(server.portfolios.get(pid)).toMatchObject({ revision: 1, updated_by: ALEX });
    expect((server.stateOf(pid) as AppState).freeCash).toBe(100);
    expect(d.meta()).toMatchObject({ revision: 1, base: { freeCash: 100 } });
    expect(d.store.getSnapshot()).toMatchObject({ status: 'synced', unsynced: false, lastEdited: { byMe: true } });
  });

  it('debounces: a burst of edits is one save', async () => {
    const { server, pid, d } = await ready(LOCAL, { debounceMs: 20 });
    d.edit(s => ({ ...s, freeCash: 1 }));
    d.edit(s => ({ ...s, freeCash: 2 }));
    d.edit(s => ({ ...s, freeCash: 3 }));
    expect(d.net.calls.filter(c => c === 'save_portfolio')).toHaveLength(0);
    await new Promise(r => setTimeout(r, 60));
    await settle();
    expect(d.net.calls.filter(c => c === 'save_portfolio')).toHaveLength(1);
    expect((server.stateOf(pid) as AppState).freeCash).toBe(3);
  });

  it('an edit that returns to the synced version cancels the save', async () => {
    const { d } = await ready();
    d.edit(s => ({ ...s, freeCash: 5 }));
    d.edit(s => ({ ...s, freeCash: 0 }));
    expect(d.store.getSnapshot()).toMatchObject({ status: 'synced', unsynced: false });
    await d.store.flushNow();
    expect(d.net.calls).not.toContain('save_portfolio');
  });

  it('edits made while a save is in flight are saved next', async () => {
    const { server, pid, d } = await ready();
    d.edit(s => ({ ...s, freeCash: 1 }));
    const first = d.store.flushNow();
    d.edit(s => ({ ...s, plannedWithdrawal: 2 }));
    await first;
    await d.store.flushNow();
    await settle();
    expect(server.stateOf(pid)).toMatchObject({ freeCash: 1, plannedWithdrawal: 2 });
    expect(server.portfolios.get(pid)!.revision).toBe(2);
  });

  it('conflict with disjoint edits: merges, retries, and shows the merge', async () => {
    const { server, pid, d } = await ready();
    server.serverSave(pid, { ...LOCAL, reminder: { intervalMonths: 12 } }, ALEX);
    d.edit(s => ({ ...s, freeCash: 42 }));
    await d.store.flushNow();
    await settle();
    expect(server.stateOf(pid)).toMatchObject({ freeCash: 42, reminder: { intervalMonths: 12 } });
    expect(d.state()).toEqual(server.stateOf(pid));
    expect(d.store.getSnapshot()).toMatchObject({ status: 'synced', prompt: null });
  });

  it('conflict on the same section: asks, holds saves, and keeps the local edit until answered', async () => {
    const server = new FakeSupabase();
    const h = server.addHousehold([{ userId: ALEX, role: 'owner', name: 'Alex' }, { userId: SAM, role: 'editor', name: 'Sam' }]);
    const pid = server.addPortfolio(h, LOCAL, ALEX);
    const d = makeDevice(server, ALEX, LOCAL, { syncMeta: known(pid, LOCAL, 0) });
    await d.store.start();
    server.serverSave(pid, { ...LOCAL, freeCash: 7 }, SAM);
    d.edit(s => ({ ...s, freeCash: 9 }));
    await d.store.flushNow();
    await settle();
    expect(d.store.getSnapshot().prompt).toMatchObject({ kind: 'conflict', sections: ['cash'], editor: 'Sam' });

    // More edits while the prompt is open don't save over the other version.
    d.edit(s => ({ ...s, tickerOverrides: { TEST1: 'US_SMALL_CAP' } }));
    await d.store.flushNow();
    expect(server.portfolios.get(pid)!.revision).toBe(1);

    // An incomplete answer changes nothing.
    d.store.resolveConflict({});
    expect(d.store.getSnapshot().prompt).toMatchObject({ kind: 'conflict' });

    d.store.resolveConflict({ cash: 'local' });
    await settle();
    expect(server.stateOf(pid)).toMatchObject({ freeCash: 9, tickerOverrides: { TEST1: 'US_SMALL_CAP' } });
  });

  it('offline: keeps the edits, shows unsynced, and replays them when the connection returns', async () => {
    const { server, pid, d } = await ready();
    d.net.offline = true;
    d.edit(s => ({ ...s, freeCash: 77 }));
    await d.store.flushNow();
    expect(d.store.getSnapshot()).toMatchObject({ status: 'offline', unsynced: true, errorCode: 'network' });
    expect(server.portfolios.get(pid)!.revision).toBe(0);

    d.edit(s => ({ ...s, plannedWithdrawal: 3 })); // still offline: queued with the rest
    await new Promise(r => setTimeout(r, 20));      // a retry fails too
    expect(d.store.getSnapshot().status).toBe('offline');

    d.net.offline = false;
    await d.store.retryNow();                       // e.g. the browser's `online` event
    await settle();
    expect(server.stateOf(pid)).toMatchObject({ freeCash: 77, plannedWithdrawal: 3 });
    expect(d.store.getSnapshot()).toMatchObject({ status: 'synced', unsynced: false, errorCode: null });
  });

  it('offline replay goes through the merge path when someone saved meanwhile', async () => {
    const { server, pid, d } = await ready();
    d.net.offline = true;
    d.edit(s => ({ ...s, freeCash: 5 }));
    await d.store.flushNow();
    server.serverSave(pid, { ...LOCAL, decompositions: { TEST1: { US_LARGE_CAP: 1 } } }, ALEX);
    d.net.offline = false;
    await new Promise(r => setTimeout(r, 20)); // the scheduled retry
    await settle();
    expect(server.stateOf(pid)).toMatchObject({ freeCash: 5, decompositions: { TEST1: { US_LARGE_CAP: 1 } } });
  });

  it('no edit access: a permanent error, not a retry loop', async () => {
    const server = new FakeSupabase();
    const h = server.addHousehold([{ userId: ALEX, role: 'owner', name: 'Alex' }, { userId: VIC, role: 'viewer', name: 'Vic' }]);
    const pid = server.addPortfolio(h, LOCAL, ALEX);
    const d = makeDevice(server, VIC, LOCAL, { syncMeta: known(pid, LOCAL, 0, VIC) });
    await d.store.start();
    d.edit(s => ({ ...s, freeCash: 1 }));
    await d.store.flushNow();
    await new Promise(r => setTimeout(r, 20));
    expect(d.store.getSnapshot()).toMatchObject({ status: 'error', errorCode: 'forbidden', unsynced: true });
    expect(d.net.calls.filter(c => c === 'save_portfolio')).toHaveLength(1);
  });
});

describe('Realtime and other devices', () => {
  it("another device's save loads here when there are no local edits", async () => {
    const server = new FakeSupabase();
    const h = server.addHousehold([{ userId: ALEX, role: 'owner', name: 'Alex' }, { userId: SAM, role: 'editor', name: 'Sam' }]);
    const pid = server.addPortfolio(h, LOCAL, ALEX);
    const phone = makeDevice(server, ALEX, LOCAL, { syncMeta: known(pid, LOCAL, 0) });
    await phone.store.start();
    await settle();

    server.serverSave(pid, { ...LOCAL, freeCash: 250 }, SAM);
    await settle();
    expect(phone.state().freeCash).toBe(250);
    expect(phone.store.getSnapshot()).toMatchObject({
      status: 'synced',
      lastEdited: { name: 'Sam', byMe: false },
    });
  });

  it('with local edits, merges instead of overwriting', async () => {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), LOCAL, ALEX);
    const phone = makeDevice(server, ALEX, LOCAL, { syncMeta: known(pid, LOCAL, 0) });
    await phone.store.start();
    await settle();
    phone.edit(s => ({ ...s, reminder: { intervalMonths: 3 } }));
    server.serverSave(pid, { ...LOCAL, freeCash: 250 }, ALEX);
    await settle();
    expect(phone.state()).toMatchObject({ freeCash: 250, reminder: { intervalMonths: 3 } });
    expect(server.stateOf(pid)).toMatchObject({ freeCash: 250, reminder: { intervalMonths: 3 } });
  });

  it('ignores the echo of its own save', async () => {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), LOCAL, ALEX);
    const d = makeDevice(server, ALEX, LOCAL, { syncMeta: known(pid, LOCAL, 0) });
    await d.store.start();
    await settle();
    const reads = () => d.net.calls.filter(c => c === 'from:portfolios').length;
    const before = reads();
    d.edit(s => ({ ...s, freeCash: 1 }));
    await d.store.flushNow();
    await settle();
    expect(reads()).toBe(before);
    expect(d.applied).toBe(0);
  });

  it('dispose stops following the row', async () => {
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), LOCAL, ALEX);
    const d = makeDevice(server, ALEX, LOCAL, { syncMeta: known(pid, LOCAL, 0) });
    await d.store.start();
    await settle();
    d.store.dispose();
    server.serverSave(pid, REMOTE, ALEX);
    await settle();
    expect(d.state()).toEqual(LOCAL);
  });
});

describe('never logs portfolio data', () => {
  it('a full save/conflict/offline cycle writes nothing to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m => vi.spyOn(console, m));
    const server = new FakeSupabase();
    const pid = server.addPortfolio(personal(server), { ...LOCAL, strategy: DEFAULT_STRATEGY }, ALEX);
    const d = makeDevice(server, ALEX, LOCAL, { syncMeta: known(pid, LOCAL, 0) });
    await d.store.start();
    d.net.offline = true;
    d.edit(s => ({ ...s, freeCash: 1 }));
    await d.store.flushNow();
    d.net.offline = false;
    server.serverSave(pid, { ...LOCAL, freeCash: 2 }, ALEX);
    await d.store.retryNow();
    await settle();
    for (const s of spies) { expect(s).not.toHaveBeenCalled(); s.mockRestore(); }
  });
});
