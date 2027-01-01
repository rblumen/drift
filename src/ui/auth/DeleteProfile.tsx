// Profile → "Delete my Drift user profile and all my data" (spec-account-linking
// §5.8; spec-households R8.4). Mobile-first (§5.10): full-width 44px buttons,
// nothing on hover, no tables.
//
// 1. The user opens the section and starts. Drift reads deletion_blockers():
//    households the user alone owns that have other members. For each, the
//    user makes another member an owner or deletes the household for everyone.
// 2. With no blockers left, the user types DELETE and confirms.
// 3. DELETE /api/v1/me. On success, this browser's copy of the account is
//    removed (as on sign-out) and the app reloads at "/". On failure nothing is
//    deleted and the user can try again; Drift also retries once a day.

import { useCallback, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabase } from '../../sync/supabaseClient';
import { SyncApiError } from '../../sync/api';
import {
  deleteHousehold, deleteProfile, fetchDeletionBlockers, makeOwner, type DeletionBlocker,
} from '../../sync/meApi';
import { clearLocalPortfolio } from '../../sync/localData';
import { ConfirmDialog } from '../ConfirmDialog';
import { withErrorRef } from '../../support/diagnostics';
import { Field, FormError, Loading, secondaryButtonClass } from './controls';

/** Where the app goes after the profile is deleted. Tests replace it. */
export const afterDelete = { go: () => { window.location.assign('/'); } };

/** The client to use. Tests replace it. */
export const deleteProfileDeps = { client: (): Promise<SupabaseClient> => getSupabase() };

const dangerButtonClass =
  'inline-flex w-full min-h-[44px] items-center justify-center rounded-lg bg-danger-solid px-4 text-[15px] ' +
  'font-semibold text-white transition-colors hover:bg-danger-solid-hover disabled:cursor-not-allowed disabled:opacity-50 ' +
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-300 focus-visible:ring-offset-1';

const CONFIRM_WORD = 'DELETE';

export function deletionErrorMessage(err: unknown): string {
  return withErrorRef(deletionErrorText(err), err);
}

function deletionErrorText(err: unknown): string {
  const code = err instanceof SyncApiError ? err.code : '';
  if (code === 'deletion_blocked') return 'A household still needs another owner. Choose one below, then try again.';
  if (code === 'mfa_required') return 'Enter your authenticator code first: reload this page and sign in again.';
  if (code === 'session_ended' || code === 'not_authenticated') return 'Your session ended. Sign in again, then try again.';
  if (code === 'rate_limited') return 'Too many attempts. Wait a few minutes, then try again.';
  if (code === 'last_owner') return 'That would leave the household without an owner.';
  if (code.startsWith('snaptrade')) {
    return "Nothing was deleted: Drift couldn't reach your brokerage connections. Try again in a few minutes. " +
      'Drift also retries once a day until the deletion finishes.';
  }
  return 'Nothing was deleted. Check your connection and try again. ' +
    'If it keeps failing, Drift retries once a day until the deletion finishes.';
}

type Pending =
  | { kind: 'owner'; household: DeletionBlocker; userId: string; name: string }
  | { kind: 'household'; household: DeletionBlocker };

export function DeleteProfile() {
  const [open, setOpen] = useState(false);
  const [blockers, setBlockers] = useState<DeletionBlocker[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState<Pending | null>(null);
  const [choice, setChoice] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setError(null);
    try {
      setBlockers(await fetchDeletionBlockers(await deleteProfileDeps.client()));
    } catch (err) {
      setError(deletionErrorMessage(err));
    }
  }, []);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (err) {
      setError(deletionErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function resolve() {
    const p = pending;
    setPending(null);
    if (!p) return;
    void run(async () => {
      const client = await deleteProfileDeps.client();
      if (p.kind === 'owner') await makeOwner(client, p.household.householdId, p.userId);
      else await deleteHousehold(client, p.household.householdId);
      await load();
    });
  }

  function confirmDelete() {
    void run(async () => {
      try {
        await deleteProfile(await deleteProfileDeps.client());
      } catch (err) {
        if (err instanceof SyncApiError && err.code === 'deletion_blocked') await load();
        throw err;
      }
      clearLocalPortfolio();
      afterDelete.go();
    });
  }

  if (!open) {
    return (
      <div className="space-y-3">
        <p>
          Deletes your Drift user profile and all your data stored on Drift's servers. This can't be undone.
        </p>
        <button
          type="button"
          className={secondaryButtonClass + ' text-danger'}
          onClick={() => { setOpen(true); void load(); }}
        >
          Delete my Drift user profile and all my data
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <p>This deletes, from Drift's servers:</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>your sign-in and profile;</li>
          <li>households where you're the only member, with their portfolios, history and alerts;</li>
          <li>your brokerage connections and the holdings synced from them;</li>
          <li>your sync history, problem reports and waitlist entries.</li>
        </ul>
        <p>
          Households you share stay with their other members. Accounts you linked leave them.
          This browser's copy of your account is removed too, as when you sign out.
          It can't be undone. To keep a copy, download your portfolio first.
        </p>
      </div>

      {blockers === null ? (error ? null : <Loading />) : blockers.length > 0 ? (
        <div className="space-y-4">
          <p className="font-medium text-ink">
            First, these households need another owner, because you're their only owner:
          </p>
          {blockers.map(h => {
            const candidates = h.otherMembers;
            const selected = choice[h.householdId] ?? candidates[0]?.userId ?? '';
            const person = candidates.find(c => c.userId === selected);
            return (
              <div key={h.householdId} className="space-y-3 rounded-lg border border-line p-3">
                <p className="break-words font-medium text-ink">{h.name}</p>
                {candidates.length > 0 && (
                  <div>
                    <label htmlFor={`owner-${h.householdId}`} className="mb-1.5 block text-[14px] font-medium text-ink">
                      New owner
                    </label>
                    <select
                      id={`owner-${h.householdId}`}
                      className="block w-full min-h-[44px] rounded-lg border border-line bg-white px-3 text-[16px] text-ink"
                      value={selected}
                      onChange={e => setChoice(c => ({ ...c, [h.householdId]: e.target.value }))}
                    >
                      {candidates.map(c => <option key={c.userId} value={c.userId}>{c.displayName}</option>)}
                    </select>
                  </div>
                )}
                {person && (
                  <button
                    type="button"
                    className={secondaryButtonClass}
                    disabled={busy}
                    onClick={() => setPending({ kind: 'owner', household: h, userId: person.userId, name: person.displayName })}
                  >
                    Make {person.displayName} an owner
                  </button>
                )}
                <button
                  type="button"
                  className={secondaryButtonClass + ' text-danger'}
                  disabled={busy}
                  onClick={() => setPending({ kind: 'household', household: h })}
                >
                  Delete this household for everyone
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="space-y-3">
          <Field
            label={`Type ${CONFIRM_WORD} to confirm`}
            name="confirm-delete"
            autoComplete="off"
            autoCapitalize="characters"
            value={typed}
            onChange={e => setTyped(e.target.value)}
          />
          <button
            type="button"
            className={dangerButtonClass}
            disabled={busy || typed.trim().toUpperCase() !== CONFIRM_WORD}
            onClick={confirmDelete}
          >
            {busy ? 'Deleting…' : 'Delete my Drift user profile and all my data'}
          </button>
        </div>
      )}

      <FormError>{error}</FormError>
      {error && blockers === null && (
        <button type="button" className={secondaryButtonClass} onClick={() => void load()}>Try again</button>
      )}
      <button
        type="button"
        className={secondaryButtonClass}
        disabled={busy}
        onClick={() => { setOpen(false); setTyped(''); setError(null); }}
      >
        Cancel
      </button>

      <ConfirmDialog
        open={pending !== null}
        title={pending?.kind === 'owner' ? `Make ${pending.name} an owner?` : 'Delete this household for everyone?'}
        message={pending?.kind === 'owner'
          ? `${pending.name} becomes an owner of ${pending.household.name}. You stay an owner until your profile is deleted.`
          : `${pending?.household.name ?? 'This household'} and its portfolios are deleted for every member. Accounts members linked stay with them. This can't be undone.`}
        confirmLabel={pending?.kind === 'owner' ? 'Make owner' : 'Delete household'}
        destructive={pending?.kind === 'household'}
        onConfirm={resolve}
        onCancel={() => setPending(null)}
      />
    </div>
  );
}
