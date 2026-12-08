// src/sync/localData.ts — what this browser keeps of a signed-in portfolio, and
// removing it on sign-out (M4 follow-up, #272).
//
// Signed-in mode keeps the synced portfolio in the usual localStorage slots
// (src/store.ts: the primary slot and the backup ring) as an offline cache, plus
// the sync sidecar (src/sync/syncMeta.ts). Signing out saves any
// waiting edits to the account, then removes all of it, so nothing of the
// account stays on a shared computer.
//
// No network of its own: saving goes through the running sync store, which
// registers itself here.

import { clearState, loadState } from '../store';
import { SYNC_META_KEY, clearSyncMeta, readSyncMeta } from './syncMeta';
import { clearLinkedIds } from './linkedMeta';
import { deepEqual } from './merge';

/** Remove this browser's copy of the portfolio: primary slot, backups, and the
 *  sync sidecar. The auth session is the sign-out's job, not this one's. */
export function clearLocalPortfolio(): void {
  clearState();
  clearSyncMeta();
  clearLinkedIds();
}

/** True when this browser holds a signed-in user's copy of the account: the
 *  sync sidecar, written once the account's portfolio is loaded or created.
 *  Without it the local portfolio is a guest's own (say, an upload offer that
 *  was never answered). */
export function hasAccountData(): boolean {
  try {
    return globalThis.localStorage?.getItem(SYNC_META_KEY) != null;
  } catch {
    return false;
  }
}

/** A signed-in session ended without the sign-out dialog (expired, revoked,
 *  signed out in another tab, another user signed in): remove what this
 *  browser keeps of the account (#318). With the sidecar, that is everything
 *  clearLocalPortfolio removes; without it, only the linking keys, so a
 *  guest's own portfolio stays. */
export function clearAccountData(): void {
  if (hasAccountData()) clearLocalPortfolio();
  else clearLinkedIds();
}

type Saver = () => Promise<boolean>;
let saver: Saver | null = null;

/** The running sync store registers how to save now; it returns true when the
 *  account then has everything. Returns the unregister function. */
export function registerSaveBeforeSignOut(fn: Saver): () => void {
  saver = fn;
  return () => { if (saver === fn) saver = null; };
}

const SAVE_BEFORE_SIGN_OUT_TIMEOUT_MS = 10_000;

/** Save waiting edits to the account before signing out. True when the account
 *  has everything this browser has (also when there was nothing to save);
 *  false when the save failed, is stuck behind a conflict, or took too long. */
export async function saveBeforeSignOut(timeoutMs = SAVE_BEFORE_SIGN_OUT_TIMEOUT_MS): Promise<boolean> {
  if (saver) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
    try {
      return await Promise.race([saver(), timedOut]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  return !hasUnsyncedLocalEdits();
}

/** True when this browser holds edits the account may not have: the local
 *  portfolio differs from the revision this device last synced. Edits are saved
 *  to localStorage at once and to the account after a short delay, so this also
 *  catches a save that is still waiting. */
export function hasUnsyncedLocalEdits(): boolean {
  const meta = readSyncMeta();
  const local = loadState();
  if (!meta || !local) return false;
  return !deepEqual(local.state, meta.base);
}
