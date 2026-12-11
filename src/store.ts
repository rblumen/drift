// Client-side persistence for the portfolio rebalancer.
//
// Storage paths:
//   1. localStorage primary key  — written on every state change (immediate).
//   2. localStorage backup slots — 3 rolling snapshots, written every 5 minutes
//      when the portfolio changed (never the empty default), plus one pinned slot
//      holding the state just before rows were removed, which the ring can't
//      rotate out. If the primary slot fails validation on load (e.g. after a
//      schema change), the most-recent valid backup is used automatically and the
//      UI shows a banner.
//   3. JSON file save/load       — portable backup the user controls.
//
// The on-disk format is versioned (version: 1) so future schema migrations can
// detect and upgrade old saves rather than silently failing.
//
// Hard guardrail: this module never makes network calls. All data stays
// in the browser. The JSON file export writes only to the user's filesystem.

import type { Account, AssetClass, FundDecomposition, Position, Strategy } from './engine/types';
import { DEFAULT_STRATEGY } from './engine/strategy';
import {
  appStateSchema, type AppState, type LinkedPositionOverride, type Person, type Reminder,
} from './ingest/schema';
import { deepEqual } from './sync/merge';

export type { AppState };

const STORAGE_KEY    = 'rebalancer-v1';
const BACKUP_KEY     = 'rebalancer-v1-backups';
const PINNED_KEY     = 'rebalancer-v1-backup-pinned';
const BACKUP_LIMIT   = 3;
const REVISION_KEY   = 'rebalancer-v1-rev';
const UNREADABLE_KEY = 'rebalancer-v1-unreadable';
const SCHEMA_VERSION = 1 as const;

// ─── Default state ────────────────────────────────────────────────────────────

export const DEFAULT_APP_STATE: AppState = {
  version:         SCHEMA_VERSION,
  accounts:        [],
  positions:       [],
  strategy:        DEFAULT_STRATEGY,
  tickerOverrides: {},
  decompositions:  {},
  freeCash:        0,
  plannedWithdrawal: 0,
  reminder:        {},
  linkedPositionOverrides: {},
  people:          [],
};

// ─── Internal backup helpers ──────────────────────────────────────────────────

interface BackupEntry { ts: number; state: unknown; }

function readRawBackups(): BackupEntry[] {
  try {
    const raw = localStorage.getItem(BACKUP_KEY);
    return raw ? (JSON.parse(raw) as BackupEntry[]) : [];
  } catch {
    return [];
  }
}

function readPinnedBackup(): BackupEntry | null {
  try {
    const raw = localStorage.getItem(PINNED_KEY);
    return raw ? (JSON.parse(raw) as BackupEntry) : null;
  } catch {
    return null;
  }
}

// ─── Primary autosave ─────────────────────────────────────────────────────────

// Two-tab guard (#332). Every primary write stamps a revision in its own key. A tab
// remembers the revision it last loaded or wrote; if storage holds a different one,
// another tab saved since, and this tab's write would silently destroy that work, so
// it is refused. `undefined` = this tab never acknowledged a revision (no guard).
let knownRevision: string | null | undefined;

function readRevision(): string | null {
  try { return localStorage.getItem(REVISION_KEY); } catch { return null; }
}

/**
 * Mark whatever is in storage right now as the version this tab is working from.
 * Call after loading state that the tab then applies (startup, exiting demo, an
 * explicit "keep this tab's version").
 */
export function acknowledgeRevision(): void {
  knownRevision = readRevision();
}

/** True when another tab has saved (or cleared) since this tab last loaded or wrote. */
export function isStateStale(): boolean {
  if (knownRevision === undefined) return false;
  const current = readRevision();
  // No revision in storage means it was cleared: nothing there for a write to destroy.
  return current !== null && current !== knownRevision;
}

// What this tab last wrote (or loaded at startup), serialized. Autosave runs on every change, so the
// tab's current state differs from it only when a save was refused (the tab was
// already out of date) or saving is suspended.
let lastWrittenJson: string | null = null;

/**
 * True when this tab holds changes that are not in storage. A tab with none can
 * take another tab's newer save without losing anything (#332).
 */
export function hasUnsavedEdits(state: AppState): boolean {
  return JSON.stringify(state) !== lastWrittenJson;
}

/** Record the state this tab loaded at startup as its saved baseline. */
export function noteSavedState(state: AppState): void {
  lastWrittenJson = JSON.stringify(state);
}

function matchesStored(json: string): boolean {
  try { return localStorage.getItem(STORAGE_KEY) === json; } catch { return false; }
}

/** True when storage already holds exactly this state (another tab's save changed nothing for us). */
export function stateMatchesStored(state: AppState): boolean {
  return matchesStored(JSON.stringify(state));
}

/**
 * Persist the full app state immediately. Returns 'conflict' without writing when
 * another tab saved since this tab last loaded or wrote (#332); otherwise 'ok'.
 * Silently no-ops if storage is unavailable.
 */
export function saveState(state: AppState): 'ok' | 'conflict' {
  const json = JSON.stringify(state);
  // Nothing to write: storage already holds exactly this. Not a conflict either, and
  // no new revision, so a tab that merely opened (or received the same synced state)
  // never marks the others out of date.
  if (matchesStored(json)) { knownRevision = readRevision(); lastWrittenJson = json; return 'ok'; }
  if (isStateStale()) return 'conflict';
  try {
    const rev = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(STORAGE_KEY, json);
    localStorage.setItem(REVISION_KEY, rev);
    knownRevision = rev;
    lastWrittenJson = json;
  } catch {
    // QuotaExceededError or SecurityError in private-browsing mode — ignore.
  }
  return 'ok';
}

/** True when a storage event from another tab means this tab's copy is out of date. */
export function isForeignSaveEvent(e: { key: string | null }): boolean {
  return e.key === null || e.key === STORAGE_KEY || e.key === REVISION_KEY;
}

// ─── Rolling backup (call every ~5 minutes) ───────────────────────────────────

/**
 * Write a timestamped backup snapshot, keeping the most recent BACKUP_LIMIT entries.
 * Called periodically from the app rather than on every state change to avoid
 * writing 3× the data on each keystroke.
 */
export function saveBackup(state: AppState): void {
  try {
    const entries = readRawBackups();
    entries.unshift({ ts: Date.now(), state });
    if (entries.length > BACKUP_LIMIT) entries.length = BACKUP_LIMIT;
    localStorage.setItem(BACKUP_KEY, JSON.stringify(entries));
  } catch {
    // Ignore — primary save already succeeded.
  }
}

/**
 * The 5-minute backup: skipped when nothing changed since the newest backup, and
 * for the empty default state (a session that started on defaults after a failed
 * load must not rotate the good backups out). True when a backup was written.
 */
export function saveIntervalBackup(state: AppState): boolean {
  if (deepEqual(state, DEFAULT_APP_STATE)) return false;
  const newest = readRawBackups()[0];
  if (newest && deepEqual(newest.state, state)) return false;
  saveBackup(state);
  return true;
}

/**
 * Keep the state from just before rows are removed (a sync replaced them, or the
 * user removed them) in a slot of its own, outside the rotating ring, so later
 * backups can't push it out. Holds the latest such state.
 */
export function savePinnedBackup(state: AppState): void {
  try {
    localStorage.setItem(PINNED_KEY, JSON.stringify({ ts: Date.now(), state }));
  } catch {
    // Ignore — primary save already succeeded.
  }
}

// ─── Quarantine for an unreadable primary slot (#323) ─────────────────────────

/** Copy the unreadable primary value aside. Best effort; the original is untouched. */
function quarantineUnreadable(raw: string): void {
  try {
    if (localStorage.getItem(UNREADABLE_KEY) === raw) return;
    localStorage.setItem(UNREADABLE_KEY, raw);
  } catch {
    // Quota or unavailable storage — nothing more to do.
  }
}

/** True when an unreadable saved state is being kept aside for the user. */
export function hasUnreadableState(): boolean {
  try { return localStorage.getItem(UNREADABLE_KEY) !== null; } catch { return false; }
}

/** The kept-aside unreadable value, exactly as it was stored (null if none). */
export function readUnreadableState(): string | null {
  try { return localStorage.getItem(UNREADABLE_KEY); } catch { return null; }
}

/** Stop keeping the unreadable copy (the user chose to discard it). */
export function discardUnreadableState(): void {
  try { localStorage.removeItem(UNREADABLE_KEY); } catch { /* ignore */ }
}

/** Download the kept-aside unreadable value as a file, so it can be recovered by hand. */
export function downloadUnreadableState(): void {
  const raw = readUnreadableState();
  if (raw === null) return;
  const url    = URL.createObjectURL(new Blob([raw], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href     = url;
  anchor.download = 'portfolio-unreadable-save.json';
  anchor.click();
  URL.revokeObjectURL(url);
}

// ─── Load with automatic fallback ────────────────────────────────────────────

interface LoadResult {
  state: AppState;
  /** 'primary' = loaded from the main slot. 'backup' = primary was missing or
   *  invalid; restored from a timestamped backup. */
  source: 'primary' | 'backup';
  /** Unix ms timestamp of the backup used (only set when source = 'backup'). */
  backupTs?: number;
}

/**
 * Load and validate persisted state, falling back to the most recent valid
 * backup if the primary slot is missing, corrupt, or fails schema validation.
 * Returns null if no valid state exists anywhere.
 */
export function loadState(): LoadResult | null {
  // 1. Try primary slot.
  let primaryParseError: string | undefined;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      const r = appStateSchema.safeParse(parsed);
      if (r.success) return { state: r.data as AppState, source: 'primary' };
      primaryParseError = r.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
      console.warn('[rebalancer] Primary state failed schema validation — falling back to backups.\n', primaryParseError);
    }
  } catch (e) {
    // JSON.parse failure — fall through to backups.
    console.warn('[rebalancer] Primary state is not valid JSON — falling back to backups.', e);
  }
  // The first autosave will overwrite the unreadable primary slot, so keep a copy
  // of it first (#323).
  if (raw) quarantineUnreadable(raw);

  // 2. Primary missing or invalid — try backups (the ring and the pinned slot)
  //    from newest to oldest.
  const pinned = readPinnedBackup();
  const backups = [...readRawBackups(), ...(pinned ? [pinned] : [])]
    .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  for (const entry of backups) {
    try {
      const r = appStateSchema.safeParse(entry.state);
      if (r.success) return { state: r.data as AppState, source: 'backup', backupTs: entry.ts };
      console.warn('[rebalancer] Backup entry (ts=%d) failed schema validation — skipping.', entry.ts,
        r.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
    } catch {
      // Skip this backup entry.
    }
  }

  if (primaryParseError !== undefined || backups.length > 0) {
    // There WAS data but nothing parsed — surface a clear console error so it
    // doesn't silently vanish.
    console.error('[rebalancer] All saved states failed validation. App will start with defaults. '
      + 'Check the warnings above for details.');
  }

  return null;
}

// ─── Clear all persisted data ─────────────────────────────────────────────────

/** Wipe the primary slot and all backups, pinned included (used by "Reset / clear all"). */
export function clearState(): void {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  try { localStorage.removeItem(REVISION_KEY); } catch { /* ignore */ }
  // This tab just cleared on purpose: its next save is not a conflict with anything.
  knownRevision = null;
  clearBackups();
}

/** Wipe the backup ring, the pinned slot and any kept-aside unreadable save, keeping
 *  the primary slot (another user's copies on a shared browser, #318). */
export function clearBackups(): void {
  try { localStorage.removeItem(BACKUP_KEY);  } catch { /* ignore */ }
  try { localStorage.removeItem(PINNED_KEY);  } catch { /* ignore */ }
  try { localStorage.removeItem(UNREADABLE_KEY); } catch { /* ignore */ }
}

// ─── JSON file save ───────────────────────────────────────────────────────────

/**
 * Serialise state to a JSON file and trigger a browser download.
 * Filename includes today's date for easy archiving.
 */
/** What a saved portfolio file says about the build that wrote it: the exact
 *  version and commit, and when. Read by people (a bug report, an old backup);
 *  loading a file ignores it. No portfolio data. */
export interface SavedWith { app: 'drift'; build: string; commit: string; savedAt: string }

/** The file's contents: the portfolio, then the stamp. */
export function fileContents(state: AppState, now: Date): AppState & { savedWith: SavedWith } {
  return { ...state, savedWith: { app: 'drift', build: __BUILD_VERSION__, commit: __COMMIT_SHA__, savedAt: now.toISOString() } };
}

export function saveJson(state: AppState): void {
  const d        = new Date();
  const dateStr  = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const filename = `portfolio-${dateStr}.json`;
  const blob     = new Blob([JSON.stringify(fileContents(state, d), null, 2)], { type: 'application/json' });
  const url      = URL.createObjectURL(blob);
  const anchor   = document.createElement('a');
  anchor.href     = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

// ─── JSON file load ───────────────────────────────────────────────────────────

/**
 * Read a File object as text, parse and validate it.
 * Returns the parsed AppState on success, or a human-readable error string.
 */
export async function loadJson(
  file: File,
): Promise<AppState | { error: string }> {
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onload = e => {
      try {
        const raw = JSON.parse(e.target?.result as string) as unknown;
        const result = appStateSchema.safeParse(raw);
        if (result.success) {
          resolve(result.data as AppState);
        } else {
          resolve({ error: `Invalid portfolio file: ${result.error.issues[0]?.message ?? 'unknown error'}` });
        }
      } catch {
        resolve({ error: 'File is not valid JSON.' });
      }
    };
    reader.onerror = () => resolve({ error: 'Could not read the file.' });
    reader.readAsText(file);
  });
}

// ─── Convenience state builder ────────────────────────────────────────────────

/** The parts buildState takes: the four required fields, the rest optional. */
export interface StateParts {
  accounts:        Account[];
  positions:       Position[];
  strategy:        Strategy;
  tickerOverrides: Record<string, AssetClass>;
  decompositions?: Record<string, FundDecomposition>;
  freeCash?:       number;
  plannedWithdrawal?: number;
  reminder?:       Reminder;
  people?:         Person[];
  linkedPositionOverrides?: Record<string, LinkedPositionOverride>;
  linking?:        AppState['linking'];
}

/**
 * Assemble an AppState from its parts (an AppState itself works too). Always the
 * same key order, so a state that was loaded and not changed serialises exactly as
 * it was stored (the unchanged-save rule in saveState depends on it).
 */
export function buildState({
  accounts, positions, strategy, tickerOverrides,
  decompositions = {}, freeCash = 0, plannedWithdrawal = 0, reminder = {}, people = [],
  linkedPositionOverrides = {}, linking,
}: StateParts): AppState {
  return {
    version: SCHEMA_VERSION, accounts, positions, strategy, tickerOverrides, decompositions,
    freeCash, plannedWithdrawal, reminder, linkedPositionOverrides, people,
    ...(linking ? { linking } : {}),
  };
}
