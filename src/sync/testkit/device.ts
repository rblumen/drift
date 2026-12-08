// Test-only: one signed-in device (a browser tab) running a RemoteStore the way
// App.tsx does — local state, autosave calling schedule(), apply() replacing
// state, saveBackup and the sync sidecar in memory. Synthetic data only.

import { RemoteStore, type RemoteStoreDeps } from '../remoteStore';
import type { SyncMeta } from '../syncMeta';
import type { AppState } from '../../ingest/schema';
import type { FakeSupabase, FakeClientHandle } from './fakeSupabase';

interface Device {
  store: RemoteStore;
  net: FakeClientHandle;
  state: () => AppState;
  /** A user edit: change state and run the autosave (schedule). */
  edit: (fn: (s: AppState) => AppState) => void;
  backups: AppState[];
  /** Times another user's backups and linking keys were dropped. */
  dropped: number;
  meta: () => SyncMeta | null;
  applied: number;
}

export function makeDevice(
  server: FakeSupabase,
  userId: string,
  initial: AppState,
  { syncMeta, applyLater, ...opts }: Partial<Omit<RemoteStoreDeps, 'meta'>> & {
    syncMeta?: SyncMeta | null;
    /** Like App.tsx, where what getLocal reads catches up only after a render. */
    applyLater?: boolean;
  } = {},
): Device {
  let state = initial;
  let meta: SyncMeta | null = syncMeta ?? null;
  const backups: AppState[] = [];
  const net = server.connect(userId);
  const device = {} as Device;
  const store = new RemoteStore({
    client: net.client,
    userId,
    getLocal: () => state,
    apply: s => {
      const run = () => {
        state = s;
        device.applied += 1;
        // App.tsx: applyState → re-render → autosave effect → schedule.
        store.schedule(s);
      };
      if (applyLater) setTimeout(run, 0);
      else run();
    },
    backup: s => { backups.push(JSON.parse(JSON.stringify(s))); },
    dropForeign: () => { device.dropped += 1; },
    meta: { read: () => meta, write: m => { meta = JSON.parse(JSON.stringify(m)); } },
    debounceMs: 60_000, // tests flush explicitly unless they test the debounce
    retryDelaysMs: [5],
    ...opts,
  });
  Object.assign(device, {
    store,
    net,
    state: () => state,
    edit: (fn: (s: AppState) => AppState) => { state = fn(state); store.schedule(state); },
    backups,
    meta: () => meta,
    applied: 0,
    dropped: 0,
  });
  return device;
}
