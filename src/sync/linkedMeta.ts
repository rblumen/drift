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

export const AUTO_SYNC_KEY = 'drift-last-autosync-v1';

export function readLastAutoSync(): number | null {
  try {
    const n = Number(globalThis.localStorage?.getItem(AUTO_SYNC_KEY) ?? NaN);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function writeLastAutoSync(at: number): void {
  try { globalThis.localStorage?.setItem(AUTO_SYNC_KEY, String(at)); } catch { /* blocked storage */ }
}

export function clearLinkedIds(): void {
  writeLinkedIds([]);
  try { globalThis.localStorage?.removeItem(AUTO_SYNC_KEY); } catch { /* blocked storage */ }
}
