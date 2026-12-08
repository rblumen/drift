// src/sync/remoteStore.ts — the signed-in portfolio, kept in step with Supabase
// (spec-account-linking §5.3, §5.4). No React; src/sync/usePortfolioSync.ts
// wires it to the app.
//
// State flow:
//   start()     finds the user's household and portfolio. First sign-in with no
//               portfolio: offer to upload this browser's one (or create an
//               empty one). A remote portfolio wins by default; if this browser
//               holds a different one it isn't known to be a cache of, ask first.
//               Every state that replaces a meaningful local one is backed up
//               first (saveBackup).
//   schedule()  called by the app's autosave on every change. Debounced
//               (~1.5 s) into save_portfolio(seen revision). localStorage stays
//               the offline cache; this module only adds the remote copy.
//   conflict    save_portfolio says someone saved first: three-way section merge
//               (base = last revision this device had). Disjoint edits merge and
//               the save retries; overlapping sections become a prompt, and the
//               user picks a side per section. Nothing is discarded silently.
//   offline     a failed save keeps the edits pending and retries with backoff
//               (and on `online`), through the same path. The snapshot says
//               "unsynced" until a save succeeds.
//   realtime    another device's save arrives as a revision hint; the row is
//               re-read and loaded (no local edits) or merged (local edits).
//
// Where the revision lives: `revision`/`base` here, mirrored to localStorage
// (src/sync/syncMeta.ts) so edits made offline survive a reload.
//
// Never logs portfolio data. Errors carry codes only.

import type { SupabaseClient } from '@supabase/supabase-js';
import * as api from './api';
import { deepEqual, mergeAppState, resolveConflicts, type MergeSection, type MergeSide } from './merge';
import { readSyncMeta, writeSyncMeta, type SyncMeta } from './syncMeta';
import { appStateSchema, type AppState } from '../ingest/schema';
import { DEFAULT_APP_STATE, clearBackups, saveBackup } from '../store';
import { clearLinkedIds } from './linkedMeta';

const SAVE_DEBOUNCE_MS = 1500;
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
const DEFAULT_PORTFOLIO_NAME = 'My portfolio';

export type SyncStatus =
  | 'starting'   // finding the portfolio
  | 'synced'     // nothing pending
  | 'pending'    // edits waiting for the debounce
  | 'saving'     // a save is in flight
  | 'offline'    // last attempt failed in a retryable way; retrying
  | 'error'      // last attempt failed permanently (e.g. no edit access)
  | 'choice';    // waiting for the user (upload, replace, or conflict prompt)

export type SyncPrompt =
  | { kind: 'upload' }
  | { kind: 'replace'; editor: string | null; editedAt: string | null }
  | {
      kind: 'conflict';
      sections: MergeSection[];
      /** Who saved the other version: a name, or null when it was this user on another device. */
      editor: string | null;
      local: AppState;
      remote: AppState;
    };

export interface LastEdited {
  /** Display name; null when it was this user. */
  name: string | null;
  byMe: boolean;
  at: string;
}

export interface SyncSnapshot {
  status: SyncStatus;
  /** The signed-in portfolio, once found. */
  portfolioId: string | null;
  householdId: string | null;
  /** Goes up when another device's version arrives: linked data may have changed too. */
  remoteVersion: number;
  /** True while this device has edits the server doesn't. Drives "Not synced". */
  unsynced: boolean;
  prompt: SyncPrompt | null;
  lastEdited: LastEdited | null;
  errorCode: string | null;
}

interface MetaStore {
  read(): SyncMeta | null;
  write(meta: SyncMeta): void;
}

export interface RemoteStoreDeps {
  client: SupabaseClient;
  userId: string;
  /** The app's current state (latest edits). */
  getLocal: () => AppState;
  /** Replace the app's state (a remote version or a merge). */
  apply: (state: AppState) => void;
  backup?: (state: AppState) => void;
  /** Remove another user's backups and linking keys from this browser. */
  dropForeign?: () => void;
  meta?: MetaStore;
  debounceMs?: number;
  retryDelaysMs?: number[];
  now?: () => Date;
  /** Follow the portfolio row in Realtime (default true). */
  realtime?: boolean;
}

const INITIAL: SyncSnapshot = { status: 'starting', portfolioId: null, householdId: null, remoteVersion: 0, unsynced: false, prompt: null, lastEdited: null, errorCode: null };

function parseState(raw: unknown): AppState | null {
  const r = appStateSchema.safeParse(raw);
  return r.success ? (r.data as AppState) : null;
}

/** True when the state holds anything the user entered (not the empty default). */
export function isMeaningful(state: AppState): boolean {
  return !deepEqual(state, DEFAULT_APP_STATE);
}

interface OpenConflict {
  base: AppState;
  remote: AppState;
  row: api.PortfolioRow;
}

export class RemoteStore {
  private readonly d: Required<Omit<RemoteStoreDeps, 'client' | 'userId' | 'getLocal' | 'apply'>> & RemoteStoreDeps;
  private snap: SyncSnapshot = INITIAL;
  private readonly listeners = new Set<() => void>();

  private remoteVersion = 0;
  private householdId: string | null = null;
  private portfolioId: string | null = null;
  private revision = 0;
  private base: AppState | null = null;
  /** Latest local state not yet on the server. Whole-state saves, so the
   *  offline "queue" collapses to the newest version. */
  private pending: AppState | null = null;
  private names = new Map<string, string>();
  private lastRow: api.PortfolioRow | null = null;
  private conflict: OpenConflict | null = null;
  private replaceRow: { row: api.PortfolioRow; remote: AppState } | null = null;

  private inflight: Promise<void> | null = null;
  private again = false;
  private remoteHint = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private failure: api.SyncApiError | null = null;
  private unsubscribe: (() => void) | null = null;
  private disposed = false;
  private started = false;

  constructor(deps: RemoteStoreDeps) {
    this.d = {
      backup: saveBackup,
      dropForeign: () => { clearBackups(); clearLinkedIds(); },
      meta: { read: () => readSyncMeta(), write: m => writeSyncMeta(m) },
      debounceMs: SAVE_DEBOUNCE_MS,
      retryDelaysMs: RETRY_DELAYS_MS,
      now: () => new Date(),
      realtime: true,
      ...deps,
      // Remember what was last handed to the app: until it re-renders, getLocal still
      // returns what it showed before.
      apply: s => { this.applying = { from: deps.getLocal(), to: s }; deps.apply(s); },
    };
  }

  /** The last state handed to the app, and what the app showed then. */
  private applying: { from: AppState; to: AppState } | null = null;

  // ── Observing ────────────────────────────────────────────────────────────

  getSnapshot = (): SyncSnapshot => this.snap;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  private emit(): void {
    const prompt = this.promptNow();
    const status: SyncStatus = !this.started
      ? (this.failure ? (this.failure.transient ? 'offline' : 'error') : 'starting')
      : prompt ? 'choice'
      : this.failure ? (this.failure.transient ? 'offline' : 'error')
      : this.inflight ? 'saving'
      : this.pending ? 'pending'
      : 'synced';
    const next: SyncSnapshot = {
      status,
      portfolioId: this.portfolioId,
      householdId: this.householdId,
      remoteVersion: this.remoteVersion,
      unsynced: this.started && (this.pending !== null || prompt !== null),
      prompt,
      lastEdited: this.lastEditedNow(),
      errorCode: this.failure?.code ?? null,
    };
    if (deepEqual(next, this.snap)) return;
    this.snap = next;
    for (const l of this.listeners) l();
  }

  private promptNow(): SyncPrompt | null {
    if (this.conflict) {
      const local = this.pending ?? this.d.getLocal();
      const result = mergeAppState(this.conflict.base, local, this.conflict.remote);
      return {
        kind: 'conflict',
        sections: result.conflicts,
        editor: this.editorName(this.conflict.row.updatedBy),
        local,
        remote: this.conflict.remote,
      };
    }
    if (this.replaceRow) {
      return {
        kind: 'replace',
        editor: this.editorName(this.replaceRow.row.updatedBy),
        editedAt: this.replaceRow.row.updatedAt,
      };
    }
    if (this.started && this.portfolioId === null && this.householdId !== null) return { kind: 'upload' };
    return null;
  }

  private editorName(userId: string | null): string | null {
    if (!userId || userId === this.d.userId) return null;
    return this.names.get(userId) ?? 'A household member';
  }

  private lastEditedNow(): LastEdited | null {
    const row = this.lastRow;
    if (!row) return null;
    const byMe = row.updatedBy === this.d.userId;
    return { name: byMe ? null : this.editorName(row.updatedBy), byMe, at: row.updatedAt };
  }

  // ── Start ────────────────────────────────────────────────────────────────

  /** Find (or offer to create) the portfolio and reconcile it with this browser. */
  async start(): Promise<void> {
    try {
      await this.startInner();
      this.failure = null;
      this.attempt = 0;
    } catch (err) {
      this.fail(err, () => { void this.start(); });
    }
    this.emit();
  }

  private async startInner(): Promise<void> {
    const { client, userId } = this.d;
    const memberships = await api.listMemberships(client, userId);
    if (this.disposed) return;
    // The personal household the sign-up trigger made is the oldest owner row.
    const home = memberships.find(m => m.role === 'owner') ?? memberships[0];
    if (!home) throw new api.SyncApiError('no_household', false);
    this.householdId = home.householdId;

    const [portfolios, names] = await Promise.all([
      api.listPortfolios(client, home.householdId),
      api.listHouseholdNames(client, home.householdId),
    ]);
    if (this.disposed) return;
    this.names = names;

    const meta = this.d.meta.read();
    const known = meta && meta.userId === userId ? meta : null;
    const row = portfolios.find(p => p.id === known?.portfolioId) ?? portfolios[0] ?? null;
    const local = this.d.getLocal();
    // This browser's portfolio is another signed-in user's cached copy (shared
    // device): never offer to upload it or merge it into this account, and never
    // keep it in this user's backups (#318). Drop that user's backups and
    // continue as if the browser were empty; the copy itself is replaced below.
    const foreign = meta !== null && meta.userId !== userId;
    if (foreign) this.d.dropForeign();
    const localCounts = !foreign && isMeaningful(local);

    if (!row) {
      this.started = true;
      if (localCounts) return; // promptNow() → upload offer
      if (foreign) this.d.apply(DEFAULT_APP_STATE);
      await this.createFrom(DEFAULT_APP_STATE, false);
      return;
    }

    const remote = parseState(row.state);
    // A state this build can't read (e.g. a newer schema) is never overwritten.
    if (!remote) throw new api.SyncApiError('unreadable_remote_state', false);
    this.portfolioId = row.id;
    this.lastRow = row;
    this.started = true;

    if (deepEqual(local, remote)) {
      this.adopt(row, remote);
    } else if (known && known.portfolioId === row.id) {
      if (deepEqual(local, known.base)) {
        // No local edits since the last sync: the newer remote wins.
        this.adopt(row, remote);
        this.d.apply(remote);
      } else {
        // Edits made here while offline (or before a reload): save them from
        // the base they were made on. A newer remote turns into the merge path.
        this.base = known.base;
        this.revision = known.revision;
        this.pending = local;
        this.again = true;
      }
    } else if (!localCounts) {
      this.adopt(row, remote);
      this.d.apply(remote);
    } else {
      // This browser has a different portfolio it was never synced from. Ask.
      this.replaceRow = { row, remote };
    }

    this.follow();
    if (this.again) { this.again = false; void this.flush(); }
  }

  /** Make `row` the known server version and `remote` the merge base. */
  private adopt(row: api.PortfolioRow, remote: AppState): void {
    this.base = remote;
    this.revision = row.revision;
    this.lastRow = row;
    this.persistMeta();
  }

  private persistMeta(): void {
    if (!this.portfolioId || !this.base) return;
    this.d.meta.write({ userId: this.d.userId, portfolioId: this.portfolioId, revision: this.revision, base: this.base });
  }

  private follow(): void {
    if (!this.d.realtime || !this.portfolioId || this.unsubscribe || this.disposed) return;
    this.unsubscribe = api.subscribePortfolio(this.d.client, this.portfolioId, rev => {
      if (rev !== null && rev <= this.revision) return; // our own save's echo
      void this.refresh();
    });
  }

  // ── First sign-in choices ────────────────────────────────────────────────

  /** Answer the upload offer: this browser's portfolio, or an empty one. */
  async chooseUpload(choice: 'upload' | 'empty'): Promise<void> {
    if (this.portfolioId !== null || this.householdId === null) return;
    const local = this.d.getLocal();
    try {
      if (choice === 'upload') {
        const valid = parseState(local);
        if (!valid) throw new api.SyncApiError('invalid_local_state', false);
        await this.createFrom(await this.mapPeople(valid), true);
      } else {
        if (isMeaningful(local)) this.d.backup(local);
        await this.createFrom(DEFAULT_APP_STATE, true);
      }
      this.failure = null;
    } catch (err) {
      this.fail(err, null);
    }
    this.emit();
  }

  /** Answer "this browser has a different portfolio": keep the synced one
   *  (default) or replace it with this browser's. Both sides are backed up. */
  async chooseReplace(choice: 'remote' | 'local'): Promise<void> {
    const pick = this.replaceRow;
    if (!pick) return;
    this.replaceRow = null;
    const local = this.d.getLocal();
    if (choice === 'remote') {
      this.d.backup(local);
      this.adopt(pick.row, pick.remote);
      this.d.apply(pick.remote);
    } else {
      this.d.backup(pick.remote);
      this.adopt(pick.row, pick.remote);
      this.pending = local;
      void this.flush();
    }
    this.emit();
  }

  private async createFrom(state: AppState, applyIfDifferent: boolean): Promise<void> {
    const householdId = this.householdId!;
    const id = await api.createPortfolio(this.d.client, householdId, DEFAULT_PORTFOLIO_NAME, state);
    this.portfolioId = id;
    this.started = true;
    const row: api.PortfolioRow = {
      id, householdId, name: DEFAULT_PORTFOLIO_NAME, state, revision: 0,
      updatedBy: this.d.userId, updatedAt: this.d.now().toISOString(),
    };
    this.adopt(row, state);
    if (applyIfDifferent && !deepEqual(state, this.d.getLocal())) this.d.apply(state);
    this.follow();
  }

  /** Local owner labels become household_people (spec §5.3). Matching names
   *  reuse the existing person; account owner IDs are rewritten to match. */
  private async mapPeople(state: AppState): Promise<AppState> {
    const local = state.people ?? [];
    if (local.length === 0) return state;
    const householdId = this.householdId!;
    const existing = await api.listPeople(this.d.client, householdId);
    const byName = new Map(existing.map(p => [p.name.trim().toLowerCase(), p.id]));
    const idMap = new Map<string, string>();
    const people: { id: string; name: string }[] = [];
    for (const p of local) {
      const name = p.name.trim().slice(0, 100);
      if (!name) continue;
      const key = name.toLowerCase();
      let id = byName.get(key);
      if (!id) {
        id = await api.addPerson(this.d.client, householdId, name);
        byName.set(key, id);
      }
      idMap.set(p.id, id);
      if (!people.some(x => x.id === id)) people.push({ id, name });
    }
    const accounts = state.accounts.map(a => {
      if (!a.ownerPersonIds) return a;
      const ids = [...new Set(a.ownerPersonIds.map(id => idMap.get(id)).filter((x): x is string => !!x))];
      return { ...a, ownerPersonIds: ids };
    });
    return { ...state, people, accounts };
  }

  // ── Saving ───────────────────────────────────────────────────────────────

  /** The app changed. Debounce a save unless it matches the server version. */
  schedule(state: AppState): void {
    if (this.disposed) return;
    if (this.base && deepEqual(state, this.base) && !this.conflict) {
      this.pending = null;
      this.clearDebounce();
    } else {
      this.pending = state;
      this.clearDebounce();
      this.debounceTimer = setTimeout(() => { this.debounceTimer = null; void this.flush(); }, this.d.debounceMs);
    }
    this.emit();
  }

  /** Save now (skips the debounce). Resolves when this save attempt settles. */
  flushNow(): Promise<void> {
    this.clearDebounce();
    return this.flush();
  }

  /** Retry a failed save or start right away (e.g. the browser came back online). */
  retryNow(): Promise<void> {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (!this.started) return this.start();
    return this.flushNow();
  }

  private flush(): Promise<void> {
    if (this.inflight) { this.again = true; return this.inflight; }
    if (this.disposed || !this.pending || !this.portfolioId || this.promptNow()) return Promise.resolve();
    const p = this.saveOnce().finally(() => {
      this.inflight = null;
      this.emit();
      if (this.disposed) return;
      if (this.again && !this.failure) { this.again = false; void this.flush(); }
      else if (this.remoteHint) { this.remoteHint = false; void this.refresh(); }
    });
    this.inflight = p;
    this.emit();
    return p;
  }

  /**
   * Save a change to the portfolio together with linked-account mappings, in one call.
   * Nothing shows here until it is saved, so an account is never seen between its
   * manual rows and its synced ones. Throws `not_synced` while other edits can't be
   * saved. `build` may run several times, on newer states.
   */
  async saveMapped(build: (state: AppState) => AppState, mappings: Record<string, string | null>): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      while (this.inflight) await this.inflight;
      if (this.pending) {
        await this.flushNow();
        while (this.inflight) await this.inflight;
      }
      if (this.disposed || !this.started || !this.portfolioId || !this.base || this.pending || this.failure || this.promptNow()) {
        throw this.failure ?? new api.SyncApiError('not_synced', true);
      }
      // An edit this store hasn't been told about yet (not a state it just applied).
      const local = this.d.getLocal();
      const catchingUp = this.applying !== null && deepEqual(this.applying.to, this.base) && deepEqual(local, this.applying.from);
      if (!deepEqual(local, this.base) && !catchingUp) {
        throw new api.SyncApiError('not_synced', true);
      }
      const before = this.base;
      const sent = build(before);
      // The rows a mapping replaces stay recoverable from this browser.
      this.d.backup(before);
      let res!: api.SaveResult;
      let failed: unknown = null;
      this.clearDebounce();
      const saving = (async () => {
        try {
          res = await api.savePortfolio(this.d.client, this.portfolioId!, this.revision, sent, mappings);
        } catch (err) {
          failed = err;
          return;
        }
        if (this.disposed) return;
        if (res.status === 'conflict') {
          this.integrate(res.portfolio);
          return;
        }
        this.remoteVersion += 1; // linked data changed too: withhold until it reloads
        const row: api.PortfolioRow = {
          ...(this.lastRow as api.PortfolioRow), id: this.portfolioId!, revision: res.revision, state: sent,
          updatedBy: this.d.userId, updatedAt: this.d.now().toISOString(),
        };
        this.adopt(row, sent);
        this.emit();
        // Edits made while saving are merged with it like another device's save: a
        // part both changed is asked about, never dropped.
        const local = this.pending as AppState | null;
        if (!local) { this.d.apply(sent); return; }
        const result = mergeAppState(before, local, sent);
        if (result.conflicts.length > 0) {
          this.conflict = { base: before, remote: sent, row };
          this.clearDebounce();
          return;
        }
        this.pending = deepEqual(result.merged, sent) ? null : result.merged;
        this.d.apply(result.merged);
      })().finally(() => {
        this.inflight = null;
        this.emit();
        if (!this.disposed && (this.again || this.pending) && !this.failure) { this.again = false; void this.flush(); }
        else if (this.remoteHint) { this.remoteHint = false; void this.refresh(); }
      });
      this.inflight = saving;
      this.emit();
      await saving;
      if (failed) throw api.toSyncError(failed);
      if (res.status === 'ok') return;
    }
    throw new api.SyncApiError('not_synced', true);
  }

  private async saveOnce(): Promise<void> {
    const sent = this.pending!;
    let res: api.SaveResult;
    try {
      res = await api.savePortfolio(this.d.client, this.portfolioId!, this.revision, sent);
    } catch (err) {
      this.fail(err, () => { void this.flush(); });
      return;
    }
    this.failure = null;
    this.attempt = 0;
    if (res.status === 'ok') {
      this.revision = res.revision;
      this.base = sent;
      this.lastRow = {
        ...(this.lastRow as api.PortfolioRow), id: this.portfolioId!, revision: res.revision, state: sent,
        updatedBy: this.d.userId, updatedAt: this.d.now().toISOString(),
      };
      if (this.pending && deepEqual(this.pending, sent)) this.pending = null;
      else if (this.pending) this.again = true;
      this.persistMeta();
    } else {
      this.integrate(res.portfolio);
    }
  }

  /** Bring a newer server row in: load it, or merge it with local edits. */
  private integrate(row: api.PortfolioRow): void {
    if (row.revision <= this.revision && this.base) return;
    const remote = parseState(row.state);
    if (!remote) {
      this.failure = new api.SyncApiError('unreadable_remote_state', false);
      return;
    }
    if (row.updatedBy && !this.names.has(row.updatedBy) && row.updatedBy !== this.d.userId) void this.refreshNames();
    this.lastRow = row;
    // Told before the state is applied, so it never shows with older linked data.
    this.remoteVersion += 1;
    this.emit();
    const local = this.pending;
    if (!local || !this.base) {
      this.adopt(row, remote);
      if (!deepEqual(remote, this.d.getLocal())) this.d.apply(remote);
      return;
    }
    const result = mergeAppState(this.base, local, remote);
    if (result.conflicts.length > 0) {
      // Both sides changed the same section: ask. Saves wait until answered.
      this.conflict = { base: this.base, remote, row };
      this.clearDebounce();
      return;
    }
    this.adopt(row, remote);
    if (!deepEqual(result.merged, local)) this.d.apply(result.merged);
    this.pending = deepEqual(result.merged, remote) ? null : result.merged;
    if (this.pending) this.again = true; // retry the save with the merge
  }

  /** Answer the conflict prompt: a side for each overlapping section. */
  resolveConflict(choices: Partial<Record<MergeSection, MergeSide>>): void {
    const c = this.conflict;
    if (!c) return;
    const local = this.pending ?? this.d.getLocal();
    const result = mergeAppState(c.base, local, c.remote);
    if (result.conflicts.some(s => choices[s] === undefined)) { this.emit(); return; }
    const merged = resolveConflicts(result, local, c.remote, choices);
    // Whichever side lost a section stays recoverable from this browser's backups.
    const picked = result.conflicts.map(s => choices[s]);
    if (picked.includes('local')) this.d.backup(c.remote);
    if (picked.includes('remote')) this.d.backup(local);
    this.conflict = null;
    this.adopt(c.row, c.remote);
    if (!deepEqual(merged, local)) this.d.apply(merged);
    this.pending = deepEqual(merged, c.remote) ? null : merged;
    this.emit();
    if (this.pending) void this.flush();
  }

  /** Re-read the row and bring in a newer revision (Realtime, focus, reconnect). */
  async refresh(): Promise<void> {
    if (this.disposed || !this.portfolioId || !this.started) return;
    if (this.inflight) { this.remoteHint = true; return; }
    if (this.promptNow()) return;
    let row: api.PortfolioRow | null;
    try {
      row = await api.fetchPortfolio(this.d.client, this.portfolioId);
    } catch {
      return; // a missed refresh is harmless: the next save or event catches up
    }
    if (!row || this.disposed || this.inflight || row.revision <= this.revision) return;
    this.integrate(row);
    this.emit();
    if (this.again) { this.again = false; void this.flush(); }
  }

  private async refreshNames(): Promise<void> {
    if (!this.householdId) return;
    try {
      this.names = await api.listHouseholdNames(this.d.client, this.householdId);
      this.emit();
    } catch { /* names are cosmetic */ }
  }

  // ── Failures and teardown ────────────────────────────────────────────────

  private fail(err: unknown, retry: (() => void) | null): void {
    const e = api.toSyncError(err);
    this.failure = e;
    if (!e.transient || !retry || this.disposed) return;
    const delays = this.d.retryDelaysMs;
    const delay = delays[Math.min(this.attempt, delays.length - 1)];
    this.attempt += 1;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { this.retryTimer = null; retry(); }, delay);
  }

  private clearDebounce(): void {
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = null; }
  }

  /** Stop all timers and the Realtime subscription. Unsaved edits stay in
   *  localStorage; the next start() sees them (local differs from base). */
  dispose(): void {
    this.disposed = true;
    this.clearDebounce();
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.listeners.clear();
  }
}
