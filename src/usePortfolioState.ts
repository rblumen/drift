// The one in-memory copy of the saved portfolio (#329). App.tsx used to hold each
// AppState field in its own useState slice; this keeps the whole AppState in one
// reducer, so a new field is added in the schema and nowhere else here.
//
// Pure React state: no storage, no network. Persistence stays in App.tsx (autosave
// via store.ts) and src/sync/.

import { useMemo, useReducer, type SetStateAction } from 'react';
import { DEFAULT_APP_STATE, type AppState } from './store';

/** The fields a user edits: everything in AppState but the schema version. */
export type PortfolioField = Exclude<keyof AppState, 'version'>;

export type PortfolioAction =
  | { [K in PortfolioField]: { type: 'set'; field: K; value: SetStateAction<AppState[K]> } }[PortfolioField]
  | { type: 'replace'; state: AppState };

export function portfolioReducer(state: AppState, action: PortfolioAction): AppState {
  switch (action.type) {
    case 'set': {
      const cur = state[action.field];
      const next = typeof action.value === 'function'
        ? (action.value as (prev: typeof cur) => typeof cur)(cur)
        : action.value;
      // Same value: keep the same state object, so nothing re-renders or re-saves
      // (what useState did for an unchanged slice).
      if (Object.is(next, cur)) return state;
      return { ...state, [action.field]: next };
    }
    // Load, reset, demo, restore or a synced state. A field holding the very same
    // value counts as unchanged, as it did with one useState per field: if none
    // changed, the state object stays the same and nothing re-saves.
    case 'replace': {
      const next = { ...action.state };
      return sameFields(state, next) ? state : next;
    }
  }
}

function sameFields(a: AppState, b: AppState): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof AppState>;
  for (const k of keys) if (!Object.is(a[k], b[k])) return false;
  return true;
}

/**
 * The empty portfolio for "Reset / clear all", with fresh arrays and objects every
 * call (as the old per-field reset had), so a reset always autosaves, even from the
 * untouched default.
 */
export function emptyAppState(): AppState {
  return {
    ...DEFAULT_APP_STATE,
    accounts: [], positions: [], tickerOverrides: {}, decompositions: {}, reminder: {},
    people: [], linkedPositionOverrides: {},
  };
}

type Setter<K extends PortfolioField> = (value: SetStateAction<AppState[K]>) => void;

export interface PortfolioStore {
  state: AppState;
  /** Replace the whole portfolio with a validated AppState: the one apply path. */
  replace: (state: AppState) => void;
  setAccounts:                Setter<'accounts'>;
  setPositions:               Setter<'positions'>;
  setStrategy:                Setter<'strategy'>;
  setTickerOverrides:         Setter<'tickerOverrides'>;
  setDecompositions:          Setter<'decompositions'>;
  setFreeCash:                Setter<'freeCash'>;
  setPlannedWithdrawal:       Setter<'plannedWithdrawal'>;
  setReminder:                Setter<'reminder'>;
  setPeople:                  Setter<'people'>;
  setLinkedPositionOverrides: Setter<'linkedPositionOverrides'>;
  setLinking:                 Setter<'linking'>;
}

/** One reducer over AppState. Setters are stable across renders, like useState's. */
export function usePortfolioState(initial: AppState): PortfolioStore {
  const [state, dispatch] = useReducer(portfolioReducer, initial);
  const actions = useMemo(() => {
    const set = <K extends PortfolioField>(field: K): Setter<K> =>
      value => dispatch({ type: 'set', field, value } as PortfolioAction);
    return {
      replace: (s: AppState) => dispatch({ type: 'replace', state: s }),
      setAccounts:                set('accounts'),
      setPositions:               set('positions'),
      setStrategy:                set('strategy'),
      setTickerOverrides:         set('tickerOverrides'),
      setDecompositions:          set('decompositions'),
      setFreeCash:                set('freeCash'),
      setPlannedWithdrawal:       set('plannedWithdrawal'),
      setReminder:                set('reminder'),
      setPeople:                  set('people'),
      setLinkedPositionOverrides: set('linkedPositionOverrides'),
      setLinking:                 set('linking'),
    };
  }, []);
  return { state, ...actions };
}
