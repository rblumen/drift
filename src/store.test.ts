// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  buildState, DEFAULT_APP_STATE, saveState, loadState, clearState, saveBackup, saveIntervalBackup, savePinnedBackup,
} from './store';
import { parseAppState } from './ingest/schema';
import { DEFAULT_STRATEGY } from './engine/strategy';

// ─── buildState ───────────────────────────────────────────────────────────────

describe('buildState', () => {
  it('produces a valid AppState from slices', () => {
    const state = buildState({ accounts: [], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {} });
    expect(state.version).toBe(1);
    expect(state.accounts).toEqual([]);
    expect(state.positions).toEqual([]);
    expect(state.strategy).toEqual(DEFAULT_STRATEGY);
    expect(state.tickerOverrides).toEqual({});
  });

  it('round-trips freeCash and plannedWithdrawal', () => {
    const state = buildState({ accounts: [], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {}, decompositions: {}, freeCash: 5_000, plannedWithdrawal: 40_000 });
    expect(state.freeCash).toBe(5_000);
    expect(state.plannedWithdrawal).toBe(40_000);
    const parsed = parseAppState(state);
    expect(parsed.plannedWithdrawal).toBe(40_000);
  });
});

// ─── parseAppState (schema validation) ───────────────────────────────────────

describe('parseAppState', () => {
  it('accepts the default state', () => {
    expect(() => parseAppState(DEFAULT_APP_STATE)).not.toThrow();
  });

  it('rejects a missing version field', () => {
    const { version: _v, ...noVersion } = DEFAULT_APP_STATE;
    expect(() => parseAppState(noVersion)).toThrow();
  });

  it('rejects an unknown version', () => {
    expect(() => parseAppState({ ...DEFAULT_APP_STATE, version: 99 })).toThrow();
  });

  it('rejects an invalid tickerOverride value', () => {
    expect(() => parseAppState({
      ...DEFAULT_APP_STATE,
      tickerOverrides: { VTI: 'BOND_FUND' }, // not a valid AssetClass
    })).toThrow();
  });

  it('accepts valid tickerOverrides', () => {
    const state = parseAppState({
      ...DEFAULT_APP_STATE,
      tickerOverrides: { MYMUTF: 'US_TOTAL_MARKET' },
    });
    expect(state.tickerOverrides['MYMUTF']).toBe('US_TOTAL_MARKET');
  });

  it('accepts a full account + position payload', () => {
    const state = parseAppState({
      ...DEFAULT_APP_STATE,
      accounts: [{ id: 'a1', name: 'Schwab', institution: 'Schwab', type: 'TAXABLE' }],
      positions: [{ accountId: 'a1', ticker: 'VTI', marketValue: 50000 }],
    });
    expect(state.accounts).toHaveLength(1);
    expect(state.positions).toHaveLength(1);
  });
});

// ─── Old saves missing optional fields (#341) ────────────────────────────────

describe('an old save missing optional fields', () => {
  // A save from before these fields existed: only what was required then.
  function oldSave() {
    const {
      toleranceRel: _r, rebalanceTargetFraction: _f, preferTaxAdvantagedRebalance: _t, preferCompositeBuys: _c,
      ...strategy
    } = DEFAULT_STRATEGY;
    return {
      version: 1,
      accounts: [{ id: 'a1', name: 'Acct', institution: 'Schwab', type: 'TAXABLE' }],
      positions: [{ accountId: 'a1', ticker: 'VTI', marketValue: 100 }],
      strategy,
      tickerOverrides: {},
    };
  }

  beforeEach(() => { clearState(); });

  it('loads each missing field with the value it has always meant', () => {
    localStorage.setItem('rebalancer-v1', JSON.stringify(oldSave()));
    const { state } = loadState()!;
    expect(state.strategy.toleranceRel).toBe(0.25);
    expect(state.strategy.rebalanceTargetFraction).toBe(0.5);
    expect(state.strategy.preferTaxAdvantagedRebalance).toBe(true);
    expect(state.strategy.preferCompositeBuys).toBe(true);
    expect(state.decompositions).toEqual({});
    expect(state.freeCash).toBe(0);
    expect(state.plannedWithdrawal).toBe(0);
    expect(state.reminder).toEqual({});
    expect(state.linkedPositionOverrides).toEqual({});
    expect(state.people).toEqual([]);
    // Absent still means automatic syncs on; no default is filled in for it.
    expect(state.linking).toBeUndefined();
  });

  it('the defaults match DEFAULT_STRATEGY', () => {
    localStorage.setItem('rebalancer-v1', JSON.stringify(oldSave()));
    const s = loadState()!.state.strategy;
    expect(s.toleranceRel).toBe(DEFAULT_STRATEGY.toleranceRel);
    expect(s.rebalanceTargetFraction).toBe(DEFAULT_STRATEGY.rebalanceTargetFraction);
    expect(s.preferTaxAdvantagedRebalance).toBe(DEFAULT_STRATEGY.preferTaxAdvantagedRebalance);
    expect(s.preferCompositeBuys).toBe(DEFAULT_STRATEGY.preferCompositeBuys);
  });

  it('keeps a saved value rather than the default', () => {
    const old = oldSave();
    localStorage.setItem('rebalancer-v1', JSON.stringify({
      ...old,
      strategy: { ...old.strategy, toleranceRel: 0.1, rebalanceTargetFraction: 1, preferTaxAdvantagedRebalance: false, preferCompositeBuys: false },
    }));
    const s = loadState()!.state.strategy;
    expect(s.toleranceRel).toBe(0.1);
    expect(s.rebalanceTargetFraction).toBe(1);
    expect(s.preferTaxAdvantagedRebalance).toBe(false);
    expect(s.preferCompositeBuys).toBe(false);
  });

  it('saves once with the defaults filled in, and is then stable', () => {
    localStorage.setItem('rebalancer-v1', JSON.stringify(oldSave()));
    const first = buildState(loadState()!.state);
    expect(saveState(first)).toBe('ok');
    const stored = localStorage.getItem('rebalancer-v1');
    const rev = localStorage.getItem('rebalancer-v1-rev');
    const again = buildState(loadState()!.state);
    expect(JSON.stringify(again)).toBe(stored);
    expect(saveState(again)).toBe('ok');
    expect(localStorage.getItem('rebalancer-v1-rev')).toBe(rev);
  });
});

// ─── localStorage round-trip ──────────────────────────────────────────────────

// jsdom provides a localStorage stub in the test environment.
describe('localStorage round-trip', () => {
  beforeEach(() => {
    clearState();
  });

  it('loadState returns null when nothing is saved', () => {
    expect(loadState()).toBeNull();
  });

  it('round-trips the default state', () => {
    saveState(DEFAULT_APP_STATE);
    const loaded = loadState();
    expect(loaded).not.toBeNull();
    expect(loaded!.source).toBe('primary');
    expect(loaded!.state.version).toBe(1);
    expect(loaded!.state.accounts).toEqual([]);
    expect(loaded!.state.strategy.toleranceAbs).toBeCloseTo(0.05);
  });

  it('round-trips accounts and positions', () => {
    const state = buildState({ accounts: [{ id: 'a1', name: 'IRA', institution: 'Fidelity', type: 'TRADITIONAL_IRA' }], positions: [{ accountId: 'a1', ticker: 'FZROX', marketValue: 100_000 }], strategy: DEFAULT_STRATEGY, tickerOverrides: { XYZ: 'ALTERNATIVES' } });
    saveState(state);
    const loaded = loadState();
    expect(loaded!.state.accounts[0].name).toBe('IRA');
    expect(loaded!.state.positions[0].ticker).toBe('FZROX');
    expect(loaded!.state.tickerOverrides['XYZ']).toBe('ALTERNATIVES');
  });

  it('clearState makes loadState return null again', () => {
    saveState(DEFAULT_APP_STATE);
    clearState();
    expect(loadState()).toBeNull();
  });

  it('returns null for a corrupted stored value (with no backups)', () => {
    localStorage.setItem('rebalancer-v1', '{ not valid json }');
    expect(loadState()).toBeNull();
  });

  it('returns null when the saved version does not match (with no backups)', () => {
    localStorage.setItem('rebalancer-v1', JSON.stringify({ ...DEFAULT_APP_STATE, version: 2 }));
    expect(loadState()).toBeNull();
  });

  it('falls back to a valid backup when primary is corrupt', () => {
    saveBackup(DEFAULT_APP_STATE);
    localStorage.setItem('rebalancer-v1', '{ not valid json }');
    const loaded = loadState();
    expect(loaded).not.toBeNull();
    expect(loaded!.source).toBe('backup');
    expect(loaded!.backupTs).toBeDefined();
    expect(loaded!.state.version).toBe(1);
  });

  it('falls back to backup when primary has invalid version', () => {
    saveBackup(DEFAULT_APP_STATE);
    localStorage.setItem('rebalancer-v1', JSON.stringify({ ...DEFAULT_APP_STATE, version: 2 }));
    const loaded = loadState();
    expect(loaded!.source).toBe('backup');
  });
});

// ─── Backups that survive (#313) ─────────────────────────────────────────────

describe('interval and pinned backups (#313)', () => {
  const ring = () => JSON.parse(localStorage.getItem('rebalancer-v1-backups') ?? '[]') as { state: { freeCash: number } }[];
  const withCash = (freeCash: number) => ({ ...DEFAULT_APP_STATE, freeCash });

  beforeEach(() => localStorage.clear());

  it('an unchanged state is not written again, so idle time keeps the older backups', () => {
    saveIntervalBackup(withCash(1));
    saveIntervalBackup(withCash(2));
    for (let i = 0; i < 5; i++) expect(saveIntervalBackup(withCash(2))).toBe(false);
    expect(ring().map(e => e.state.freeCash)).toEqual([2, 1]);
  });

  it('the empty default state never enters the ring', () => {
    saveIntervalBackup(withCash(1));
    for (let i = 0; i < 3; i++) expect(saveIntervalBackup(DEFAULT_APP_STATE)).toBe(false);
    expect(ring().map(e => e.state.freeCash)).toEqual([1]);
  });

  it('the copy from before a removal survives a full turn of the ring, and loads when newest', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      savePinnedBackup(withCash(7));
      for (const c of [8, 9, 10, 11]) { vi.setSystemTime(c * 1_000); saveIntervalBackup(withCash(c)); }
      expect(ring().map(e => e.state.freeCash)).toEqual([11, 10, 9]);
      expect(JSON.parse(localStorage.getItem('rebalancer-v1-backup-pinned')!).state.freeCash).toBe(7);
      // Newest valid wins: the ring here.
      localStorage.setItem('rebalancer-v1', '{ not valid json }');
      expect(loadState()!.state.freeCash).toBe(11);
      // With the ring unreadable, the pinned copy is still there.
      localStorage.setItem('rebalancer-v1-backups', JSON.stringify(ring().map(e => ({ ...e, state: { version: 99 } }))));
      expect(loadState()).toMatchObject({ source: 'backup', backupTs: 1_000, state: { freeCash: 7 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('clearState removes the pinned copy too', () => {
    savePinnedBackup(withCash(7));
    clearState();
    expect(localStorage.getItem('rebalancer-v1-backup-pinned')).toBeNull();
    expect(loadState()).toBeNull();
  });
});

// ─── Unreadable saved state is kept aside (#323) ─────────────────────────────

describe('unreadable primary state (#323)', () => {
  beforeEach(() => { clearState(); });

  it('copies a future-version primary to the quarantine key before anything overwrites it', async () => {
    const future = JSON.stringify({ ...DEFAULT_APP_STATE, version: 99, accounts: [{ id: 'x' }] });
    localStorage.setItem('rebalancer-v1', future);
    const { hasUnreadableState, readUnreadableState } = await import('./store');
    expect(loadState()).toBeNull();
    // The first autosave after a failed load replaces the primary slot...
    saveState(DEFAULT_APP_STATE);
    expect(localStorage.getItem('rebalancer-v1')).not.toBe(future);
    // ...but the unreadable value is still there, byte for byte.
    expect(hasUnreadableState()).toBe(true);
    expect(readUnreadableState()).toBe(future);
  });

  it('keeps non-JSON garbage too, and clearState removes the copy', () => {
    localStorage.setItem('rebalancer-v1', '{not json');
    loadState();
    expect(localStorage.getItem('rebalancer-v1-unreadable')).toBe('{not json');
    clearState();
    expect(localStorage.getItem('rebalancer-v1-unreadable')).toBeNull();
  });

  it('does not quarantine a readable or missing primary', () => {
    loadState();
    saveState(DEFAULT_APP_STATE);
    loadState();
    expect(localStorage.getItem('rebalancer-v1-unreadable')).toBeNull();
  });
});

// ─── Two tabs do not overwrite each other (#332) ─────────────────────────────

describe('two-tab save guard (#332)', () => {
  beforeEach(() => { clearState(); vi.resetModules(); });

  // Each dynamic import after resetModules is a fresh module instance, like a separate
  // tab: its own remembered revision, a shared localStorage.
  async function openTab() {
    vi.resetModules();
    const tab = await import('./store');
    tab.loadState();
    tab.acknowledgeRevision();
    return tab;
  }

  it('refuses a stale tab write instead of overwriting the other tab', async () => {
    const a = await openTab();
    const b = await openTab();
    const withAccount = a.buildState({ accounts: [{ id: 'a1', name: 'Acct', institution: 'Schwab', type: 'TAXABLE' }], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {} });
    expect(a.saveState(withAccount)).toBe('ok');
    expect(b.isStateStale()).toBe(true);
    expect(b.saveState(b.buildState({ accounts: [], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {} }))).toBe('conflict');
    expect(a.loadState()!.state.accounts).toHaveLength(1);
  });

  it('a tab that reloaded the newer version can save again, and consecutive saves are fine', async () => {
    const a = await openTab();
    const b = await openTab();
    a.saveState(a.buildState({ accounts: [], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {} }));
    b.loadState();
    b.acknowledgeRevision();
    expect(b.saveState(b.buildState({ accounts: [], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {}, decompositions: {}, freeCash: 5 }))).toBe('ok');
    expect(b.saveState(b.buildState({ accounts: [], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {}, decompositions: {}, freeCash: 6 }))).toBe('ok');
    expect(a.isStateStale()).toBe(true);
  });

  it('opening a second tab and re-saving unchanged state does not mark the first out of date', async () => {
    const a = await openTab();
    const state = a.buildState({ accounts: [{ id: 'a1', name: 'Acct', institution: 'Schwab', type: 'TAXABLE' }], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {} });
    a.saveState(state);
    const b = await openTab();
    // The app saves once on mount with what it just loaded.
    const l = b.loadState()!.state;
    expect(b.saveState(b.buildState({ accounts: l.accounts, positions: l.positions, strategy: l.strategy, tickerOverrides: l.tickerOverrides }))).toBe('ok');
    expect(a.isStateStale()).toBe(false);
    expect(a.saveState(a.buildState({ accounts: state.accounts, positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {}, decompositions: {}, freeCash: 7 }))).toBe('ok');
  });

  it('knows whether a tab holds changes that are not in storage', async () => {
    const a = await openTab();
    const b = await openTab();
    const mk = (cash: number) => b.buildState({ accounts: [], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {}, decompositions: {}, freeCash: cash });
    // Saved: nothing unsaved, so another tab's newer save can be taken as it is.
    expect(b.saveState(mk(1))).toBe('ok');
    expect(b.hasUnsavedEdits(mk(1))).toBe(false);
    // The other tab saves; this tab has still changed nothing.
    a.loadState();
    a.acknowledgeRevision();
    a.saveState(a.buildState({ accounts: [], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {}, decompositions: {}, freeCash: 2 }));
    expect(b.hasUnsavedEdits(mk(1))).toBe(false);
    // An edit made while out of date is refused, so it exists only in this tab.
    expect(b.saveState(mk(3))).toBe('conflict');
    expect(b.hasUnsavedEdits(mk(3))).toBe(true);
  });

  it('a stale tab holding the same state as storage is not in conflict', async () => {
    const a = await openTab();
    const b = await openTab();
    const same = a.buildState({ accounts: [], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {}, decompositions: {}, freeCash: 9 });
    a.saveState(same);
    expect(b.isStateStale()).toBe(true);
    expect(b.stateMatchesStored(same)).toBe(true);
    expect(b.saveState(same)).toBe('ok');
    expect(b.isStateStale()).toBe(false);
  });

  it('clearBackups drops the kept-aside unreadable save but leaves the primary slot and its revision', async () => {
    const a = await openTab();
    a.saveState(a.buildState({ accounts: [], positions: [], strategy: DEFAULT_STRATEGY, tickerOverrides: {}, decompositions: {}, freeCash: 3 }));
    const rev = localStorage.getItem('rebalancer-v1-rev');
    localStorage.setItem('rebalancer-v1-unreadable', '{"version":99}');
    a.clearBackups();
    expect(localStorage.getItem('rebalancer-v1-unreadable')).toBeNull();
    expect(localStorage.getItem('rebalancer-v1')).not.toBeNull();
    expect(localStorage.getItem('rebalancer-v1-rev')).toBe(rev);
    expect(a.isStateStale()).toBe(false);
  });

  it('flags only storage events for the primary slot, the revision, or a clear', async () => {
    const { isForeignSaveEvent } = await import('./store');
    expect(isForeignSaveEvent({ key: 'rebalancer-v1' })).toBe(true);
    expect(isForeignSaveEvent({ key: null })).toBe(true);
    expect(isForeignSaveEvent({ key: 'rebalancer-v1-backups' })).toBe(false);
  });
});

describe('fileContents (the saved portfolio file)', () => {
  it('stamps the exact build and time, and loads back as the same portfolio', async () => {
    const { fileContents } = await import('./store');
    const file = fileContents(DEFAULT_APP_STATE, new Date('2026-12-11T17:00:00Z'));
    expect(file.savedWith).toEqual({ app: 'drift', build: __BUILD_VERSION__, commit: __COMMIT_SHA__, savedAt: '2026-12-11T17:00:00.000Z' });
    const { savedWith: _stamp, ...portfolio } = file;
    expect(portfolio).toEqual(DEFAULT_APP_STATE);
    // Loading ignores the stamp: it is not part of the portfolio.
    const loaded = parseAppState(JSON.parse(JSON.stringify(file)));
    expect(loaded).not.toHaveProperty('savedWith');
    expect(loaded.accounts).toEqual(DEFAULT_APP_STATE.accounts);
  });
});
