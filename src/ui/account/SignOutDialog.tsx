// Sign out (M4 follow-up, #272). Used by the account menu and the Profile page.
//
// Signing out ends this device's session and removes this browser's copy of
// the portfolio, so nothing of the account is left behind (a shared computer
// keeps nothing, and the app doesn't quietly turn into guest mode). The
// portfolio stays in the Drift account; anyone who wants a local copy can
// download one first. It finishes with a full page load of "/", so nothing
// from the signed-in session stays in memory.
//
// When it opens, it first saves any changes still waiting to reach the
// account, then signs out. Only if that save fails (offline, a conflict to
// resolve, or too slow) does it ask, since signing out would lose them. If
// signing out itself fails, it says so and offers to try again.
//
// `everywhere` (from Profile's "Sign out everywhere") also ends every other
// session of the account: other devices and browsers, and any copy of this
// session's tokens, are signed out and lose access at once. Saving first and
// clearing this browser work the same either way.

import { useCallback, useEffect, useRef, useState } from 'react';
import { btnDanger, btnGhost } from '../buttons';
import { Modal } from '../Modal';
import { signOut } from '../../sync/session';
import { clearLocalPortfolio, saveBeforeSignOut } from '../../sync/localData';

/** Where the app goes after signing out: a full load of "/". Tests replace it
 *  (jsdom can't navigate). */
export const afterSignOut = { go: () => { window.location.assign('/'); } };

interface Props {
  open: boolean;
  onClose: () => void;
  /** Sign out on every device, not just this one. */
  everywhere?: boolean;
}

type Phase = 'signing-out' | 'confirm-unsynced' | 'failed';

export function SignOutDialog({ open, onClose, everywhere = false }: Props) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [phase, setPhase] = useState<Phase>('signing-out');

  const finish = useCallback(() => {
    setPhase('signing-out');
    signOut(everywhere ? 'global' : 'local')
      .then(() => {
        clearLocalPortfolio();
        afterSignOut.go();
      })
      .catch(() => { setPhase('failed'); });
  }, [everywhere]);

  // Once per opening, even when StrictMode runs effects twice.
  const started = useRef(false);
  useEffect(() => {
    if (!open) { started.current = false; return; }
    if (started.current) return;
    started.current = true;
    setPhase('signing-out');
    void saveBeforeSignOut().then(saved => {
      if (saved) finish();
      else setPhase('confirm-unsynced');
    });
  }, [open, finish]);

  const asking = open && phase !== 'signing-out';

  if (!open) return null;

  if (!asking) {
    return (
      <p
        role="status"
        className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-full bg-brand-ink px-4 py-2 text-[13px] text-white shadow-lg"
      >
        {everywhere ? 'Signing out everywhere…' : 'Signing out…'}
      </p>
    );
  }

  const unsynced = phase === 'confirm-unsynced';
  return (
    <Modal
      role="alertdialog"
      titleId="signout-title"
      title={unsynced ? 'Sign out and lose recent changes?' : "Couldn't sign out"}
      descriptionId="signout-desc"
      onClose={onClose}
      initialFocus={cancelRef}
      actions={
        <>
          <button ref={cancelRef} className={btnGhost} onClick={onClose}>Cancel</button>
          <button className={unsynced ? btnDanger : btnGhost} onClick={finish}>
            {unsynced ? (everywhere ? 'Sign out everywhere anyway' : 'Sign out anyway') : 'Try again'}
          </button>
        </>
      }
    >
      {unsynced ? (
        <p>
          Drift couldn't save your latest changes to your account. You may be offline, or
          another device changed the portfolio too. Signing out now removes those changes from
          this browser. To keep them, cancel and try again once Drift shows they're saved, or
          download the portfolio first.
        </p>
      ) : (
        <p role="alert">Check your connection and try again.</p>
      )}
    </Modal>
  );
}
