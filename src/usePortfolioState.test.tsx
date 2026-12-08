// @vitest-environment jsdom
//
// #329: the one portfolio reducer that replaced App.tsx's per-field useState slices.
// Synthetic data only.
import { describe, it, expect } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { DEFAULT_APP_STATE, buildState, type AppState } from './store';
import { DEFAULT_STRATEGY } from './engine/strategy';
import {
  emptyAppState, portfolioReducer, usePortfolioState, type PortfolioStore,
} from './usePortfolioState';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ACCOUNT = { id: 'a1', name: 'Sample', institution: 'X', type: 'TAXABLE' as const };
const POSITION = { accountId: 'a1', ticker: 'VTI', marketValue: 100 };
const SAMPLE: AppState = buildState({
  accounts: [ACCOUNT], positions: [POSITION], strategy: DEFAULT_STRATEGY, tickerOverrides: {}, freeCash: 50,
});

describe('portfolioReducer', () => {
  it('sets one field and keeps the others', () => {
    const next = portfolioReducer(SAMPLE, { type: 'set', field: 'freeCash', value: 75 });
    expect(next.freeCash).toBe(75);
    expect(next.accounts).toBe(SAMPLE.accounts);
    expect(next.positions).toBe(SAMPLE.positions);
    expect(SAMPLE.freeCash).toBe(50);
  });

  it('applies an updater to the current value', () => {
    const next = portfolioReducer(SAMPLE, { type: 'set', field: 'positions', value: cur => cur.filter(p => p.ticker !== 'VTI') });
    expect(next.positions).toEqual([]);
  });

  it('returns the same state object when a set changes nothing', () => {
    expect(portfolioReducer(SAMPLE, { type: 'set', field: 'freeCash', value: 50 })).toBe(SAMPLE);
    expect(portfolioReducer(SAMPLE, { type: 'set', field: 'accounts', value: cur => cur })).toBe(SAMPLE);
  });

  it('can set and clear the optional linking field', () => {
    const on = portfolioReducer(SAMPLE, { type: 'set', field: 'linking', value: { autoSync: false } });
    expect(on.linking).toEqual({ autoSync: false });
    const off = portfolioReducer(on, { type: 'set', field: 'linking', value: undefined });
    expect(off.linking).toBeUndefined();
  });

  it('replaces the whole state', () => {
    const next = portfolioReducer(SAMPLE, { type: 'replace', state: DEFAULT_APP_STATE });
    expect(next).toEqual(DEFAULT_APP_STATE);
    expect(next).not.toBe(DEFAULT_APP_STATE);
  });

  it('keeps the same object when a replace carries the very same field values', () => {
    expect(portfolioReducer(SAMPLE, { type: 'replace', state: { ...SAMPLE } })).toBe(SAMPLE);
  });

  it('treats a replace that drops linking as a change', () => {
    const linked = { ...SAMPLE, linking: { autoSync: true } };
    const { linking: _drop, ...rest } = linked;
    const next = portfolioReducer(linked, { type: 'replace', state: rest });
    expect(next).not.toBe(linked);
    expect(next.linking).toBeUndefined();
  });

  it('a reset to emptyAppState() always changes state, even from the empty default', () => {
    const empty = emptyAppState();
    expect(buildState(empty)).toEqual(buildState(DEFAULT_APP_STATE));
    expect(emptyAppState().accounts).not.toBe(empty.accounts);
    expect(portfolioReducer(empty, { type: 'replace', state: emptyAppState() })).not.toBe(empty);
  });
});

describe('usePortfolioState', () => {
  function mount(initial: AppState) {
    const seen: PortfolioStore[] = [];
    function Probe() { seen.push(usePortfolioState(initial)); return null; }
    const root = createRoot(document.createElement('div'));
    act(() => { root.render(<Probe />); });
    return { latest: () => seen[seen.length - 1], renders: () => seen.length, root };
  }

  it('starts from the initial state and updates through its setters', () => {
    const p = mount(SAMPLE);
    expect(p.latest().state).toBe(SAMPLE);
    act(() => { p.latest().setFreeCash(10); p.latest().setPeople([{ id: 'p1', name: 'Alex' }]); });
    expect(p.latest().state.freeCash).toBe(10);
    expect(p.latest().state.people).toEqual([{ id: 'p1', name: 'Alex' }]);
    act(() => { p.root.unmount(); });
  });

  it('keeps its setters stable across renders, and the state object across a no-op set', () => {
    const p = mount(SAMPLE);
    const first = p.latest();
    act(() => { first.setFreeCash(11); });
    expect(p.latest().setFreeCash).toBe(first.setFreeCash);
    expect(p.latest().replace).toBe(first.replace);
    const before = p.latest().state;
    act(() => { p.latest().setFreeCash(11); });
    // Effects keyed on the state (autosave) see no change.
    expect(p.latest().state).toBe(before);
    act(() => { p.root.unmount(); });
  });

  it('replace swaps in a whole state', () => {
    const p = mount(DEFAULT_APP_STATE);
    act(() => { p.latest().replace(SAMPLE); });
    expect(buildState(p.latest().state)).toEqual(SAMPLE);
    act(() => { p.root.unmount(); });
  });
});

describe('buildState', () => {
  it('serialises a state in a fixed key order whatever order its parts come in', () => {
    const shuffled = {
      linking: { autoSync: false }, people: [], reminder: {}, tickerOverrides: {}, strategy: DEFAULT_STRATEGY,
      positions: [POSITION], accounts: [ACCOUNT], freeCash: 1, plannedWithdrawal: 2, decompositions: {},
      linkedPositionOverrides: {},
    };
    expect(Object.keys(buildState(shuffled))).toEqual([
      'version', 'accounts', 'positions', 'strategy', 'tickerOverrides', 'decompositions',
      'freeCash', 'plannedWithdrawal', 'reminder', 'linkedPositionOverrides', 'people', 'linking',
    ]);
    expect(JSON.stringify(buildState(buildState(shuffled)))).toBe(JSON.stringify(buildState(shuffled)));
  });
});
