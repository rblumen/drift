// src/sync/linkedMeta.ts — which Drift accounts this device last knew to be linked.
//
// Account IDs only, never holdings. Offline or before the portfolio loads, the
// app can't see linked holdings; this stops it from trading on those accounts'
// old manual rows, or as if they were empty. Cleared on sign-out (localData.ts).

export const LINKED_META_KEY = 'drift-linked-v1';

export function readLinkedIds(): string[] {
  try {
    const v: unknown = JSON.parse(globalThis.localStorage?.getItem(LINKED_META_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function writeLinkedIds(ids: string[]): void {
  try {
    if (ids.length === 0) globalThis.localStorage?.removeItem(LINKED_META_KEY);
    else globalThis.localStorage?.setItem(LINKED_META_KEY, JSON.stringify(ids));
  } catch {
    // Quota or blocked storage.
  }
}

/** When this device last started an automatic sync, per user: another user
 *  signing in on the same browser starts from scratch (#318). */
const AUTO_SYNC_PREFIX = 'drift-last-autosync-v1';
const autoSyncKey = (userId: string) => `${AUTO_SYNC_PREFIX}:${userId}`;

export function readLastAutoSync(userId: string): number | null {
  try {
    const n = Number(globalThis.localStorage?.getItem(autoSyncKey(userId)) ?? NaN);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Null removes the stamp. */
export function writeLastAutoSync(userId: string, at: number | null): void {
  try {
    if (at === null) globalThis.localStorage?.removeItem(autoSyncKey(userId));
    else globalThis.localStorage?.setItem(autoSyncKey(userId), String(at));
  } catch { /* blocked storage */ }
}

/** Remove the linked-account IDs and every user's auto-sync time (and the
 *  key used before it was per user). */
export function clearLinkedIds(): void {
  writeLinkedIds([]);
  try {
    const store = globalThis.localStorage;
    if (!store) return;
    const keys: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k === AUTO_SYNC_PREFIX || k?.startsWith(`${AUTO_SYNC_PREFIX}:`)) keys.push(k);
    }
    for (const k of keys) store.removeItem(k);
  } catch { /* blocked storage */ }
}
