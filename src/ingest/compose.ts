// src/ingest/compose.ts — combine a portfolio's AppState with its linked holdings
// into the engine's Position[] (spec-account-linking D8, §4.5).
//
// Pure: no React, no Supabase, no network. Runs in the browser today and is
// importable by server code later.

import type { Position } from '../engine/types.js';
import type { AppState } from './schema.js';
import { secKey, type HoldingRow } from './adapters/snaptrade.js';

/**
 * One `holdings` row for the portfolio, joined with its `account_assignments.account_id`:
 * the Drift `Account.id` that the linked account feeds (null while unmapped).
 */
export type LinkedHolding = HoldingRow & { account_id: string | null };

/** The key a linked holding is known by: its ticker, or `SEC:<security_id>` when it has none (§4.2). */
export function linkedHoldingKey(h: Pick<HoldingRow, 'ticker' | 'security_id'>): string {
  const t = h.ticker?.trim();
  return t ? t : secKey(h.security_id);
}

/** The `linkedPositionOverrides` key for a position: `${accountId}:${tickerOrSecKey}`. */
export function linkedOverrideKey(accountId: string, key: string): string {
  return `${accountId}:${key}`;
}

/** Linked Drift account → the time of its synced set; null when part of it was
 *  never read. Accounts not in it aren't linked. */
export type SyncTimes = ReadonlyMap<string, number | null>;

type ComposeState = Pick<AppState, 'accounts' | 'positions' | 'linkedPositionOverrides'>;

/** The oldest time among the linked accounts feeding each Drift account, so a manual
 *  set is replaced only when every source is newer. An account none of whose sources
 *  was ever read isn't linked yet. */
export function syncTimes(accounts: { accountId: string | null; lastSyncedAt: string | null }[]): SyncTimes {
  const parts = new Map<string, (number | null)[]>();
  for (const a of accounts) {
    if (a.accountId === null) continue;
    const t = a.lastSyncedAt === null ? NaN : Date.parse(a.lastSyncedAt);
    parts.set(a.accountId, [...(parts.get(a.accountId) ?? []), Number.isNaN(t) ? null : t]);
  }
  const out = new Map<string, number | null>();
  for (const [id, times] of parts) {
    const read = times.filter((t): t is number => t !== null);
    if (read.length > 0) out.set(id, read.length < times.length ? null : Math.min(...read));
  }
  return out;
}

/** Accounts showing their synced set: linked, with no manual rows newer than it. Sets
 *  are compared whole, never row by row, which would bring back sold positions. */
export function syncedAccounts(state: ComposeState, times: SyncTimes): Set<string> {
  const out = new Set<string>();
  for (const { id } of state.accounts) {
    const syncedAt = times.get(id);
    if (syncedAt === undefined) continue;
    const rows = state.positions.filter(p => p.accountId === id);
    const newest = Math.max(...rows.map(p => p.lastUpdatedAt ?? -Infinity));
    if (rows.length === 0 || (syncedAt !== null && newest <= syncedAt)) out.add(id);
  }
  return out;
}

type Overrides = AppState['linkedPositionOverrides'];

/** Tickers match whatever their case: hand edits uppercase them, SnapTrade IDs don't. */
const lockKey = (accountId: string, ticker: string) => linkedOverrideKey(accountId, ticker.toUpperCase());

/** Lock key → locked, for the account's rows (any locked lot locks the ticker). */
function rowLocks(rows: Position[]): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const p of rows) {
    const key = lockKey(p.accountId, p.ticker);
    out.set(key, out.get(key) === true || p.locked === true);
  }
  return out;
}

function overrideLocks(overrides: Overrides, accountId: string): Map<string, boolean> {
  const prefix = linkedOverrideKey(accountId, '');
  const out = new Map<string, boolean>();
  for (const [key, { locked }] of Object.entries(overrides ?? {})) {
    if (!key.startsWith(prefix)) continue;
    const k = lockKey(accountId, key.slice(prefix.length));
    out.set(k, out.get(k) === true || locked);
  }
  return out;
}

/** Set (or with null, remove) one override, whatever case it was stored in. */
function setOverride(overrides: Overrides, accountId: string, ticker: string, locked: boolean | null): void {
  const key = lockKey(accountId, ticker);
  const prefix = linkedOverrideKey(accountId, '');
  for (const k of Object.keys(overrides)) {
    if (k.startsWith(prefix) && lockKey(accountId, k.slice(prefix.length)) === key) delete overrides[k];
  }
  if (locked !== null) overrides[linkedOverrideKey(accountId, ticker)] = { locked };
}

/**
 * The state to write to a portfolio file: every position the app shows, linked
 * holdings included (#401). `AppState.positions` alone holds only the manual
 * rows, so a file built from it would drop every linked account's holdings.
 * Loaded back, a linked account's rows are no newer than its synced set, so the
 * synced set still wins; in guest mode they load as ordinary rows.
 */
export function exportState<S extends { positions: Position[] }>(state: S, shown: Position[]): S {
  return { ...state, positions: shown };
}

/** Move removed rows' locks to overrides: the row's choice is the latest one. */
export function moveLocks(overrides: Overrides, rows: Position[]): Overrides {
  const out = { ...overrides };
  const locks = rowLocks(rows);
  for (const p of rows) setOverride(out, p.accountId, p.ticker, locks.get(lockKey(p.accountId, p.ticker)) ? true : null);
  return out;
}

/**
 * Compose the engine's positions: for each account, the newer of its manual set
 * (CSV or hand-entered, `AppState.positions`) and its synced set.
 *
 * - Several linked accounts mapped to one account are **combined, not dropped**
 *   (#234): holdings with the same key are summed, so each (account, key) appears
 *   once; the Positions table and `linkedPositionOverrides` both address a position
 *   by account + ticker.
 * - `lastUpdatedAt` is the holding's `as_of` (the oldest, when combined, so a stale
 *   source is never hidden by a fresh one).
 * - Locks come from the replaced manual row while it is stored, otherwise from
 *   `linkedPositionOverrides[accountId:key]`.
 * - Holdings that are unmapped, mapped to an account not in `state.accounts`, or whose
 *   account isn't in `times`, are left out.
 */
export function composePositions(state: ComposeState, linked: LinkedHolding[], times: SyncTimes = new Map()): Position[] {
  const synced = syncedAccounts(state, times);

  // accountId → key → combined position (Map keeps first-seen order).
  const byAccount = new Map<string, Map<string, Position>>();
  for (const h of linked) {
    const accountId = h.account_id;
    if (accountId === null || !synced.has(accountId)) continue;

    const key = linkedHoldingKey(h);
    const asOf = Date.parse(h.as_of);
    const incoming: Position = {
      accountId,
      ticker: key,
      marketValue: h.market_value,
      ...(h.description ? { description: h.description } : {}),
      ...(h.cost_basis !== null ? { costBasis: h.cost_basis } : {}),
      ...(Number.isNaN(asOf) ? {} : { lastUpdatedAt: asOf }),
    };

    let positions = byAccount.get(accountId);
    if (!positions) { positions = new Map(); byAccount.set(accountId, positions); }
    const prev = positions.get(key);
    positions.set(key, prev ? combine(prev, incoming) : incoming);
  }

  const locks = rowLocks(state.positions.filter(p => synced.has(p.accountId)));
  const out: Position[] = state.positions.filter(p => !synced.has(p.accountId));
  for (const account of state.accounts) {
    const positions = byAccount.get(account.id);
    if (!positions) continue;
    const overrides = overrideLocks(state.linkedPositionOverrides, account.id);
    for (const p of positions.values()) {
      const key = lockKey(account.id, p.ticker);
      const locked = locks.get(key) ?? overrides.get(key);
      out.push(locked ? { ...p, locked: true } : p);
    }
  }
  return out;
}

/** Linked Drift accounts whose replaced manual rows may be removed without asking:
 *  every source was read in full, and the synced set isn't empty. An empty set still
 *  replaces the rows on screen, but a sync that came back empty by mistake must not
 *  delete them (#335); the user is asked instead, as for an incomplete sync. */
export function removableIds(
  times: SyncTimes,
  accounts: { accountId: string | null; holdingsComplete: boolean }[],
  holdings: { account_id: string | null }[],
): Set<string> {
  const held = new Set(holdings.map(h => h.account_id));
  return new Set([...times.keys()].filter(id =>
    held.has(id) && accounts.every(a => a.accountId !== id || a.holdingsComplete)));
}

/** Manual rows that a newer synced set replaced, in the accounts whose rows may go. */
export function replacedRows(state: ComposeState, times: SyncTimes, ids: ReadonlySet<string>): Position[] {
  const synced = syncedAccounts(state, times);
  return state.positions.filter(p => synced.has(p.accountId) && ids.has(p.accountId));
}

export interface PositionEdit {
  positions: Position[];
  linkedPositionOverrides: Overrides;
  /** Accounts whose synced set this edit replaces: ask first. */
  overwrites: string[];
  /** Synced accounts the edit would empty. Refused: unlinking is how to do that. */
  refused: string[];
  /** Linked accounts whose manual set it empties: they show their synced set again. */
  reverts: string[];
}

/** A row's identity for comparing edits: locks and the display-only edit time don't count. */
const exceptLock = (p: Position) => JSON.stringify({ ...p, locked: undefined, editedAt: undefined });

/** True when an account's rows are the same, locks included. */
export function sameRows(a: Position[], b: Position[]): boolean {
  return a.length === b.length
    && a.every((p, i) => exceptLock(p) === exceptLock(b[i]) && !!p.locked === !!b[i].locked);
}

/** Accounts whose rows an edit changes. */
export function editedAccounts(before: Position[], after: Position[]): string[] {
  const ids = [...new Set([...before, ...after].map(p => p.accountId))];
  return ids.filter(id => !sameRows(before.filter(p => p.accountId === id), after.filter(p => p.accountId === id)));
}

/**
 * Turn an edit of the composed positions (`before` → `after`) into stored decisions.
 *
 * Changing anything but locks in a linked account stores a manual set: a full copy of
 * what was shown, with the edit. All of its rows are dated just after the synced set
 * it replaces, and no later than just after the newest server time seen (sync times,
 * synced rows), whatever this device's clock says (#327): it wins until every source
 * is newer, and a sync after the edit replaces it even if the clock runs ahead.
 * Being a full copy, it needs no grouping of rows entered at different times.
 * Unchanged synced accounts store nothing. Locks carry over by ticker; an unlock is an
 * explicit `locked: false`. The rows also carry `editedAt`, this device's clock at the edit,
 * for display only (#387): the stamp above orders, `editedAt` is what "updated" shows.
 */
export function editPositions(
  state: ComposeState, times: SyncTimes, before: Position[], after: Position[], now: number,
): PositionEdit {
  const synced = syncedAccounts(state, times);
  let overrides: Overrides = { ...state.linkedPositionOverrides };
  const overwrites: string[] = [];
  const refused: string[] = [];
  const reverts: string[] = [];
  const linked = new Set(state.accounts.map(a => a.id).filter(id => times.has(id)));
  const positions = after.filter(p => !linked.has(p.accountId));
  // The newest server time this device has seen: sync times and synced rows'
  // dates. With none, there is nothing to order against but this device's clock.
  const seen = Math.max(0, ...[...times.values()].filter((t): t is number => t !== null),
    ...before.filter(p => synced.has(p.accountId)).map(p => p.lastUpdatedAt ?? 0));
  const cap = seen > 0 ? seen + 1 : now;

  for (const id of linked) {
    const old = before.filter(p => p.accountId === id);
    const next = after.filter(p => p.accountId === id);
    const stored = state.positions.filter(p => p.accountId === id);
    if (!synced.has(id) && sameRows(old, next)) {
      positions.push(...next);
    } else if (old.length === next.length && old.every((p, i) => exceptLock(p) === exceptLock(next[i]))) {
      if (!synced.has(id)) { positions.push(...next); continue; }
      // Locks only. A replaced row still stored is the lock's record until it goes.
      const changed = new Map<string, boolean>();
      old.forEach((p, i) => {
        if (!!p.locked === !!next[i].locked) return;
        changed.set(lockKey(id, p.ticker), !!next[i].locked);
        setOverride(overrides, id, p.ticker, next[i].locked ? true : null);
      });
      positions.push(...stored.map(p => {
        const locked = changed.get(lockKey(id, p.ticker));
        return locked === undefined ? p : { ...p, locked };
      }));
    } else if (next.length === 0) {
      if (synced.has(id)) {
        refused.push(id);
        positions.push(...stored);
      } else {
        reverts.push(id);
        overrides = moveLocks(overrides, old);
      }
    } else {
      if (synced.has(id)) overwrites.push(id);
      // After the synced set it replaces, and never after the newest server time
      // seen: a device clock running ahead must not date it in the future (#327).
      const floor = Math.max((times.get(id) ?? 0) + 1, ...(synced.has(id) ? old.map(p => (p.lastUpdatedAt ?? 0) + 1) : []));
      const at = Math.max(floor, Math.min(now, cap));
      // Rows the edit left alone or changed in place keep their own lock; imported or
      // added ones take their ticker's.
      const kept = new Map<string, number>();
      const rowKey = (p: Position) => JSON.stringify({ ...p, editedAt: undefined });
      for (const p of old) kept.set(rowKey(p), (kept.get(rowKey(p)) ?? 0) + 1);
      const isKept = (p: Position) => {
        const n = kept.get(rowKey(p)) ?? 0;
        if (n > 0) kept.set(rowKey(p), n - 1);
        return n > 0 || p.edited === true;
      };
      const locks = new Map([...overrideLocks(state.linkedPositionOverrides, id), ...rowLocks(old)]);
      for (const p of next) {
        const locked = isKept(p) ? p.locked : p.locked ?? locks.get(lockKey(id, p.ticker));
        positions.push({ ...p, lastUpdatedAt: at, editedAt: now, ...(locked === undefined ? {} : { locked }) });
        // The row is the lock's record now.
        setOverride(overrides, id, p.ticker, null);
      }
      // A locked holding the new set lacks is locked again if a sync brings it back.
      const nextKeys = new Set(next.map(p => lockKey(id, p.ticker)));
      for (const p of old) if (p.locked && !nextKeys.has(lockKey(id, p.ticker))) setOverride(overrides, id, p.ticker, true);
    }
  }
  return { positions, linkedPositionOverrides: overrides, overwrites, refused, reverts };
}

/**
 * Combine rows that share an account and ticker into one, in first-seen order:
 * the same rule as several linked accounts mapped to one account (#234), applied
 * to a CSV import whose file accounts map to one account. Market value and
 * (when every row has it) cost basis are summed; a per-share price is kept only
 * when the rows agree on it.
 */
export function combineSameTicker(rows: Position[]): Position[] {
  const byKey = new Map<string, Position>();
  for (const p of rows) {
    const key = `${p.accountId}\u0000${p.ticker}`;
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, p); continue; }
    const price = prev.price !== undefined && prev.price === p.price ? prev.price : undefined;
    byKey.set(key, { ...combine(prev, p), ...(price !== undefined ? { price } : {}) });
  }
  return [...byKey.values()];
}

function combine(a: Position, b: Position): Position {
  const costBasis = a.costBasis !== undefined && b.costBasis !== undefined
    ? a.costBasis + b.costBasis
    : undefined;
  const lastUpdatedAt = a.lastUpdatedAt !== undefined && b.lastUpdatedAt !== undefined
    ? Math.min(a.lastUpdatedAt, b.lastUpdatedAt)
    : (a.lastUpdatedAt ?? b.lastUpdatedAt);
  const description = a.description ?? b.description;
  return {
    accountId: a.accountId,
    ticker: a.ticker,
    marketValue: a.marketValue + b.marketValue,
    ...(description !== undefined ? { description } : {}),
    ...(costBasis !== undefined ? { costBasis } : {}),
    ...(lastUpdatedAt !== undefined ? { lastUpdatedAt } : {}),
  };
}
