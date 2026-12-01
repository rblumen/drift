// src/sync/localData.ts — what this browser keeps of a signed-in portfolio, and
// removing it on sign-out (M4 follow-up, #272).
//
// Signed-in mode keeps the synced portfolio in the usual localStorage slots
// (src/store.ts: the primary slot and the backup ring) as an offline cache, plus
// the sync sidecar (src/sync/syncMeta.ts). Signing out leaves all of it unless
// the user asks to remove it, which matters on a shared computer.
//
// Local only: no network.

import { clearState, loadState } from '../store';
import { clearSyncMeta, readSyncMeta } from './syncMeta';
import { deepEqual } from './merge';

/** Remove this browser's copy of the portfolio: primary slot, backups, and the
 *  sync sidecar. The auth session is the sign-out's job, not this one's. */
export function clearLocalPortfolio(): void {
  clearState();
  clearSyncMeta();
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
