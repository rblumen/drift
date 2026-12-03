// src/ingest/compose.ts — combine a portfolio's AppState with its linked holdings
// into the engine's Position[] (spec-account-linking D8, §4.5).
//
// Pure: no React, no Supabase, no network. Runs in the browser today and is
// importable by server code later.

import type { Position } from '../engine/types';
import type { AppState } from './schema';
import { secKey, type HoldingRow } from './adapters/snaptrade';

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

/** Lock choices on an account's manual rows, so a sync replacing them keeps locks. */
function manualLocks(rows: Position[]): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const p of rows) {
    const key = linkedOverrideKey(p.accountId, p.ticker.toUpperCase());
    out.set(key, out.get(key) === true || p.locked === true);
  }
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
 * - `linkedPositionOverrides[accountId:key].locked` applies `locked`; without one, a
 *   lock on the replaced manual row does.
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

  const overrides = state.linkedPositionOverrides ?? {};
  const locks = manualLocks(state.positions.filter(p => synced.has(p.accountId)));
  const out: Position[] = state.positions.filter(p => !synced.has(p.accountId));
  for (const account of state.accounts) {
    const positions = byAccount.get(account.id);
    if (!positions) continue;
    for (const p of positions.values()) {
      const locked = overrides[linkedOverrideKey(account.id, p.ticker)]?.locked
        ?? locks.get(linkedOverrideKey(account.id, p.ticker.toUpperCase()));
      out.push(locked ? { ...p, locked: true } : p);
    }
  }
  return out;
}

type Decisions = Pick<ComposeState, 'positions'> & { linkedPositionOverrides: AppState['linkedPositionOverrides'] };

/** Drop manual rows that a newer synced set replaced, keeping their locks. Null when
 *  there are none. `ids`: the accounts whose rows may go. */
export function dropReplacedRows(state: ComposeState, times: SyncTimes, ids: ReadonlySet<string>): Decisions | null {
  const synced = syncedAccounts(state, times);
  const gone = state.positions.filter(p => synced.has(p.accountId) && ids.has(p.accountId));
  if (gone.length === 0) return null;
  const linkedPositionOverrides = { ...state.linkedPositionOverrides };
  for (const [key, locked] of manualLocks(gone)) {
    if (locked && !(key in linkedPositionOverrides)) linkedPositionOverrides[key] = { locked: true };
  }
  return { positions: state.positions.filter(p => !gone.includes(p)), linkedPositionOverrides };
}

export interface PositionEdit extends Decisions {
  /** Accounts whose synced set this edit replaces: ask first. */
  overwrites: string[];
  /** Synced accounts the edit would empty. Refused: unlinking is how to do that. */
  refused: string[];
}

const exceptLock = (p: Position) => JSON.stringify({ ...p, locked: undefined });

/**
 * Turn an edit of the composed positions (`before` → `after`) into stored decisions.
 *
 * Changing anything but locks in a synced account starts a manual set: a full copy of
 * what was shown, with the edit, dated so it wins until a newer sync. Being a full
 * copy, it needs no grouping of rows entered at different times. Other synced
 * accounts store nothing.
 */
export function editPositions(
  state: ComposeState, times: SyncTimes, before: Position[], after: Position[], now: number,
): PositionEdit {
  const synced = syncedAccounts(state, times);
  const overrides = { ...state.linkedPositionOverrides };
  const overwrites: string[] = [];
  const refused: string[] = [];
  const positions = after.filter(p => !synced.has(p.accountId));

  for (const id of synced) {
    const old = before.filter(p => p.accountId === id);
    const next = after.filter(p => p.accountId === id);
    const keep = () => positions.push(...state.positions.filter(p => p.accountId === id));
    const sameRows = old.length === next.length && old.every((p, i) => exceptLock(p) === exceptLock(next[i]));
    if (sameRows) {
      old.forEach((p, i) => {
        if (!!p.locked !== !!next[i].locked) overrides[linkedOverrideKey(id, p.ticker)] = { locked: !!next[i].locked };
      });
      keep();
    } else if (next.length === 0) {
      refused.push(id);
      keep();
    } else {
      overwrites.push(id);
      // A lock carried on the row lives there now, so unlocking it later sticks.
      for (const p of next) if (p.locked) delete overrides[linkedOverrideKey(id, p.ticker)];
      const syncedAt = times.get(id) ?? -Infinity;
      const wins = next.some(p => (p.lastUpdatedAt ?? -Infinity) > syncedAt);
      positions.push(...(wins ? next : next.map(p => ({ ...p, lastUpdatedAt: now }))));
    }
  }
  return { positions, linkedPositionOverrides: overrides, overwrites, refused };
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
