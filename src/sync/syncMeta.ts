// src/sync/syncMeta.ts — what this device last knew about the synced portfolio.
//
// Signed-in mode keeps the selected portfolio in the usual localStorage slot
// (src/store.ts) as an offline cache. This sidecar remembers which portfolio
// that is, the revision it was last loaded or saved at, and that revision's
// state (the merge base). With it, edits made offline or before a reload are
// recognised on the next start (local differs from base) and saved through the
// normal conflict/merge path instead of being lost or silently overwritten.
//
// Local only: no network. Written only in signed-in mode.

import { appStateSchema, type AppState } from '../ingest/schema';

export const SYNC_META_KEY = 'drift-sync-v1';

export interface SyncMeta {
  userId: string;
  portfolioId: string;
  revision: number;
  base: AppState;
}

type Storage_ = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storage(): Storage_ | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function readSyncMeta(store: Storage_ | undefined = storage()): SyncMeta | null {
  try {
    const raw = store?.getItem(SYNC_META_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<SyncMeta>;
    if (typeof v.userId !== 'string' || typeof v.portfolioId !== 'string' || typeof v.revision !== 'number') return null;
    const base = appStateSchema.safeParse(v.base);
    if (!base.success) return null;
    return { userId: v.userId, portfolioId: v.portfolioId, revision: v.revision, base: base.data as AppState };
  } catch {
    return null;
  }
}

export function writeSyncMeta(meta: SyncMeta, store: Storage_ | undefined = storage()): void {
  try {
    store?.setItem(SYNC_META_KEY, JSON.stringify(meta));
  } catch {
    // Quota or blocked storage: sync still works for this page load.
  }
}

export function clearSyncMeta(store: Storage_ | undefined = storage()): void {
  try { store?.removeItem(SYNC_META_KEY); } catch { /* ignore */ }
}
