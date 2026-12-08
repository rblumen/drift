// src/sync/linkedRules.ts — decisions behind the Linked accounts screen
// (spec-account-linking §5.5). Pure: no React, no network.

import type { AccountType, Position } from '../engine/types';
import type { AppState } from '../ingest/schema';
import { linkedOverrideKey, moveLocks } from '../ingest/compose';
import { suggestAccountType } from '../ingest/newAccount';
import type { AssignedAccount, LinkedData, SyncRunResult } from './linkedApi';

const DAY_MS = 24 * 60 * 60 * 1000;
const AUTO_SYNC_AFTER_MS = 12 * 60 * 60 * 1000;
/** At most one automatic sync an hour on this device: SnapTrade's own data is often
 *  more than 12 hours old, so reopening the app would otherwise sync every time. */
const AUTO_SYNC_GAP_MS = 60 * 60 * 1000;
const STALE_DAYS = 4;
const STALE_WARN_DAYS = 7;

interface AccountLabel { institution: string; name: string | null; mask: string | null }

export function accountLabel(a: AccountLabel): string {
  return [a.institution, a.name, a.mask ? `••${a.mask}` : null].filter(Boolean).join(' ');
}

/** Suggested only when SnapTrade's data says so; the user always confirms (§5.5). */
export function suggestedType(a: { accountType: string | null; name: string | null }): AccountType | null {
  // SnapTrade's account type is read by the rule imports use for names (#378),
  // and outranks the name: an "IRA" the owner named "Individual" is an IRA. Many
  // institutions send a generic type ("investmentAccount"), which says nothing,
  // and then the name is read instead.
  const fromType = suggestAccountType(a.accountType);
  // A plan account with "Roth" in its name gets no guess either way: the 401(k)
  // type is treated as tax-deferred.
  if (fromType === 'FOUR_OH_ONE_K' && /\broth\b/i.test(a.name ?? '')) return null;
  return fromType ?? suggestAccountType(a.name);
}

export function ageDays(iso: string | null, now: number): number | null {
  const t = iso === null ? NaN : Date.parse(iso);
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((now - t) / DAY_MS));
}

export function syncedText(iso: string | null, now: number): string {
  const days = ageDays(iso, now);
  if (days === null) return 'Not read yet';
  return days === 0 ? 'Synced within a day' : `Last synced ${days} day${days === 1 ? '' : 's'} ago`;
}

export const isStale = (iso: string | null, now: number) =>
  iso !== null && now - Date.parse(iso) > STALE_DAYS * DAY_MS;

/** Sync on open: scheduled sync is on, and the oldest account is over 12 hours old. */
export function autoSyncDue(times: (string | null)[], lastAuto: number | null, now: number): boolean {
  if (times.length === 0) return false;
  if (lastAuto !== null && now - lastAuto >= 0 && now - lastAuto < AUTO_SYNC_GAP_MS) return false;
  return times.some(t => t === null || !(now - Date.parse(t) <= AUTO_SYNC_AFTER_MS));
}

/** What Results must say about linked accounts. Informs; never blocks trades. */
export function resultNotices(
  data: LinkedData, accountIds: ReadonlySet<string>, synced: ReadonlySet<string>, now: number,
): string[] {
  const names = (as: AssignedAccount[]) => as.map(accountLabel).join(', ');
  const unmapped = data.accounts.filter(a => a.accountId === null || !accountIds.has(a.accountId));
  const mapped = data.accounts.filter(a => !unmapped.includes(a));
  const unread = mapped.filter(a => a.lastSyncedAt === null);
  const shown = mapped.filter(a => a.lastSyncedAt !== null && synced.has(a.accountId!));
  const incomplete = shown.filter(a => !a.holdingsComplete);
  const stale = shown.filter(a => now - Date.parse(a.lastSyncedAt!) > STALE_WARN_DAYS * DAY_MS);
  return [
    unmapped.length > 0 && `Not matched to an account, so left out of these results: ${names(unmapped)}.`,
    unread.length > 0 && `Not read yet, so left out of these results: ${names(unread)}.`,
    incomplete.length > 0 && `Some holdings aren't supported or couldn't be told apart, so totals may be off: ${names(incomplete)}.`,
    stale.length > 0 && `Not synced for over ${STALE_WARN_DAYS} days, so these results may be out of date: ${names(stale)}.`,
  ].filter((x): x is string => typeof x === 'string');
}

export type MapTarget =
  | { kind: 'existing'; accountId: string }
  | { kind: 'new'; accountId: string; name: string; institution: string; type: AccountType };

/** The portfolio once a linked account feeds `target`: manual rows there go, whatever
 *  their dates, and their locks are kept. Safe to apply twice. */
export function mapState(state: AppState, target: MapTarget): AppState {
  const id = target.accountId;
  if (target.kind === 'new') {
    if (state.accounts.some(a => a.id === id)) return state;
    return { ...state, accounts: [...state.accounts, { id, name: target.name, institution: target.institution, type: target.type }] };
  }
  const gone = state.positions.filter(p => p.accountId === id);
  if (gone.length === 0) return state;
  return {
    ...state,
    positions: state.positions.filter(p => p.accountId !== id),
    linkedPositionOverrides: moveLocks(state.linkedPositionOverrides, gone),
  };
}

export type UnlinkMode = 'keep' | 'remove';

/** The portfolio once accounts are unlinked: what they show becomes manual rows, or the
 *  accounts go. Safe to apply twice. */
export function unlinkState(state: AppState, ids: ReadonlySet<string>, shown: Position[], mode: UnlinkMode): AppState {
  const positions = state.positions.filter(p => !ids.has(p.accountId));
  if (mode === 'keep') return { ...state, positions: [...positions, ...shown.filter(p => ids.has(p.accountId))] };
  return {
    ...state,
    accounts: state.accounts.filter(a => !ids.has(a.id)),
    positions,
    linkedPositionOverrides: Object.fromEntries(Object.entries(state.linkedPositionOverrides)
      .filter(([key]) => ![...ids].some(id => key.startsWith(linkedOverrideKey(id, ''))))),
  };
}

const RUN_TEXT: Record<string, string> = {
  time_budget: 'Some accounts will sync next time.',
  snaptrade_rate_limited: 'SnapTrade is limiting requests. Try again in a few minutes.',
  holdings_write_failed: "Some accounts couldn't be saved. Try again.",
  account_fetch_failed: "Some accounts couldn't be read. Try again.",
  account_unreadable: "Some accounts couldn't be fully read, so they keep their last synced holdings. A newly connected account can take a few minutes.",
  lists_disagree: "SnapTrade's lists didn't agree, so some accounts weren't updated.",
  stale_data: 'SnapTrade has nothing newer for some accounts.',
  account_missing: 'SnapTrade no longer lists some accounts. They keep their last synced holdings.',
  positions_skipped: 'Some holdings were left out; those accounts are marked incomplete.',
  needs_reauth: 'A connection needs to be reconnected.',
  connection_missing: 'SnapTrade no longer lists a connection. Reconnect it or remove it.',
  removal_pending: 'A removed connection is still being deleted.',
};

export function runText(run: SyncRunResult): string {
  const count = `Synced ${run.accounts_synced} of ${run.accounts_total} account${run.accounts_total === 1 ? '' : 's'}.`;
  const why = run.error_code ? RUN_TEXT[run.error_code] : undefined;
  return why ? `${count} ${why}` : run.status === 'ok' ? count : `${count} Try again.`;
}

const ERROR_TEXT: Record<string, string> = {
  network: "Can't reach Drift. Check your connection and try again.",
  sync_in_progress: 'A sync is already running. Try again in a minute or two.',
  sync_cooldown: 'You synced a moment ago. Try again in a minute.',
  rate_limited: 'Too many requests. Wait a few minutes and try again.',
  linking_unavailable: "Linking isn't available here.",
  snaptrade_rate_limited: 'SnapTrade is limiting requests. Try again in a few minutes.',
  snaptrade_unavailable: "SnapTrade isn't responding. Try again later.",
  not_synced: "Your latest changes aren't saved yet, so this wasn't done. Try again once they are.",
  forbidden: "You can't change this portfolio.",
  already_assigned: 'That account is already used in this household.',
  mfa_required: 'Sign in again with your authenticator code.',
  // The session was signed out (on another device, or everywhere) or revoked.
  session_ended: "You've been signed out. Sign in again.",
  not_authenticated: "You've been signed out. Sign in again.",
};

export function errorText(code: string): string {
  return ERROR_TEXT[code] ?? `Something went wrong (${code}). Try again.`;
}
