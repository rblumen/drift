// M4 exit test (#272, build plan M4): "a forced conflict merges disjoint edits
// and asks about overlapping ones".
//
// Two devices of one user, plus a second household member, share a portfolio
// on a fake server that enforces save_portfolio's revision check. Both devices
// start from revision 0 and edit before either syncs, so the second save is a
// forced conflict. Synthetic data only.

import { describe, expect, it } from 'vitest';
import { DEFAULT_STRATEGY } from '../engine/strategy';
import type { AppState } from '../ingest/schema';
import { FakeSupabase, settle } from './testkit/fakeSupabase';
import { makeDevice } from './testkit/device';
import type { SyncMeta } from './syncMeta';

const ALEX = 'a0000000-0000-4000-8000-000000000001';
const SAM = 'a0000000-0000-4000-8000-000000000002';

const BASE: AppState = {
  version: 1,
  accounts: [{ id: 'acct-1', name: 'Joint Brokerage', institution: 'Brokerage A', type: 'TAXABLE' }],
  positions: [{ accountId: 'acct-1', ticker: 'TEST1', marketValue: 1000 }],
  strategy: DEFAULT_STRATEGY,
  tickerOverrides: {},
  decompositions: {},
  freeCash: 0,
  plannedWithdrawal: 0,
  reminder: {},
  linkedPositionOverrides: {},
  people: [],
};

function setup() {
  const server = new FakeSupabase();
  const household = server.addHousehold([
    { userId: ALEX, role: 'owner', name: 'Alex' },
    { userId: SAM, role: 'editor', name: 'Sam' },
  ]);
  const portfolioId = server.addPortfolio(household, BASE, ALEX);
  // Both devices already synced revision 0 (the sidecar says so).
  const meta = (userId: string): SyncMeta => ({ userId, portfolioId, revision: 0, base: BASE });
  const desktop = makeDevice(server, ALEX, BASE, { syncMeta: meta(ALEX), realtime: false });
  const phone = makeDevice(server, ALEX, BASE, { syncMeta: meta(ALEX), realtime: false });
  const sam = makeDevice(server, SAM, BASE, { syncMeta: meta(SAM), realtime: false });
  return { server, portfolioId, desktop, phone, sam };
}

describe('forced conflict (M4 exit)', () => {
  it('merges disjoint edits automatically and retries the save', async () => {
    const { server, portfolioId, desktop, phone } = setup();
    await desktop.store.start();
    await phone.store.start();

    // Both edit revision 0, different sections.
    desktop.edit(s => ({ ...s, accounts: [...s.accounts, { id: 'acct-2', name: 'Roth IRA', institution: 'Brokerage A', type: 'ROTH_IRA' }] }));
    phone.edit(s => ({ ...s, tickerOverrides: { TEST1: 'US_LARGE_CAP' } }));

    await phone.store.flushNow();               // phone wins revision 1
    await desktop.store.flushNow();             // desktop: conflict → merge → retry
    await settle();

    const stored = server.stateOf(portfolioId) as AppState;
    expect(server.portfolios.get(portfolioId)!.revision).toBe(2);
    expect(stored.accounts.map(a => a.id)).toEqual(['acct-1', 'acct-2']);
    expect(stored.tickerOverrides).toEqual({ TEST1: 'US_LARGE_CAP' });
    // The desktop now shows both edits without having been asked anything.
    expect(desktop.state()).toEqual(stored);
    expect(desktop.store.getSnapshot()).toMatchObject({ status: 'synced', unsynced: false, prompt: null });
  });

  it('asks about a section both sides changed, and saves the per-section choice', async () => {
    const { server, portfolioId, desktop, sam } = setup();
    await desktop.store.start();
    await sam.store.start();

    // Overlap on positions, plus one disjoint edit each.
    desktop.edit(s => ({ ...s, positions: [{ accountId: 'acct-1', ticker: 'TEST1', marketValue: 1500 }], freeCash: 200 }));
    sam.edit(s => ({ ...s, positions: [{ accountId: 'acct-1', ticker: 'TEST1', marketValue: 1700 }], reminder: { intervalMonths: 6 } }));

    await sam.store.flushNow();
    await desktop.store.flushNow();
    await settle();

    // Nothing was written by the losing save, and nothing was guessed.
    expect(server.portfolios.get(portfolioId)!.revision).toBe(1);
    const snap = desktop.store.getSnapshot();
    expect(snap.status).toBe('choice');
    expect(snap.unsynced).toBe(true);
    expect(snap.prompt).toMatchObject({ kind: 'conflict', sections: ['positions'], editor: 'Sam' });
    // The local edit is still on screen while the user decides.
    expect(desktop.state().positions[0].marketValue).toBe(1500);

    // Keep Sam's positions; the desktop's cash edit and Sam's reminder both survive.
    desktop.store.resolveConflict({ positions: 'remote' });
    await settle();

    const stored = server.stateOf(portfolioId) as AppState;
    expect(server.portfolios.get(portfolioId)!.revision).toBe(2);
    expect(stored.positions[0].marketValue).toBe(1700);
    expect(stored.freeCash).toBe(200);
    expect(stored.reminder).toEqual({ intervalMonths: 6 });
    expect(desktop.state()).toEqual(stored);
    // The overridden local version is recoverable.
    expect(desktop.backups.at(-1)?.positions[0].marketValue).toBe(1500);
    expect(desktop.store.getSnapshot()).toMatchObject({ status: 'synced', prompt: null });
  });

  it('keeps the local side when the user picks it', async () => {
    const { server, portfolioId, desktop, phone } = setup();
    await desktop.store.start();
    await phone.store.start();
    desktop.edit(s => ({ ...s, strategy: { ...s.strategy, toleranceAbs: 0.03 } }));
    phone.edit(s => ({ ...s, strategy: { ...s.strategy, toleranceAbs: 0.07 } }));
    await phone.store.flushNow();
    await desktop.store.flushNow();
    await settle();

    expect(desktop.store.getSnapshot().prompt).toMatchObject({ kind: 'conflict', sections: ['strategy'], editor: null });
    desktop.store.resolveConflict({ strategy: 'local' });
    await settle();
    expect((server.stateOf(portfolioId) as AppState).strategy.toleranceAbs).toBe(0.03);
    // The other device's version went to a backup.
    expect(desktop.backups.at(-1)?.strategy.toleranceAbs).toBe(0.07);
  });
});
