// Sign out (M4 follow-up, #272). Used by the account menu and the Profile page.
//
// Signing out ends this device's session and removes this browser's copy of
// the portfolio, so nothing of the account is left behind (a shared computer
// keeps nothing, and the app doesn't quietly turn into guest mode). The
// portfolio stays in the Drift account; anyone who wants a local copy can
// download one first. It finishes with a full page load of "/", so nothing
// from the signed-in session stays in memory.
//
// When it opens, it signs out right away. It asks first only when this browser
// has changes the account may not have yet, since signing out would lose them.
// If signing out fails, it says so and offers to try again.

import { useCallback, useEffect, useRef, useState } from 'react';
import { btnDanger, btnGhost } from '../buttons';
import { signOut } from '../../sync/session';
import { clearLocalPortfolio, hasUnsyncedLocalEdits } from '../../sync/localData';

/** Where the app goes after signing out: a full load of "/". Tests replace it
 *  (jsdom can't navigate). */
export const afterSignOut = { go: () => { window.location.assign('/'); } };

interface Props {
  open: boolean;
  onClose: () => void;
}

type Phase = 'signing-out' | 'confirm-unsynced' | 'failed';

export function SignOutDialog({ open, onClose }: Props) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [phase, setPhase] = useState<Phase>('signing-out');

  const finish = useCallback(() => {
    setPhase('signing-out');
    signOut()
      .then(() => {
        clearLocalPortfolio();
        afterSignOut.go();
      })
      .catch(() => { setPhase('failed'); });
  }, []);

  // Once per opening, even when StrictMode runs effects twice.
  const started = useRef(false);
  useEffect(() => {
    if (!open) { started.current = false; return; }
    if (started.current) return;
    started.current = true;
    if (hasUnsyncedLocalEdits()) setPhase('confirm-unsynced');
    else finish();
  }, [open, finish]);

  const asking = open && phase !== 'signing-out';

  useEffect(() => {
    if (!asking) return;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [asking, onClose]);

  if (!open) return null;

  if (!asking) {
    return <p role="status" className="sr-only">Signing out…</p>;
  }

  const unsynced = phase === 'confirm-unsynced';
  return (
    <>
      <div aria-hidden="true" onClick={onClose} className="fixed inset-0 z-40 bg-[rgba(17,22,29,0.34)]" />
      <div className="fixed inset-0 z-50 flex items-center justify-center px-4" onClick={onClose}>
        <div
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="signout-title"
          aria-describedby="signout-desc"
          onClick={e => e.stopPropagation()}
          className="w-full max-w-md bg-white rounded-[14px] shadow-[0_16px_40px_-16px_rgba(8,40,85,0.25)]"
        >
          <div className="px-5 pt-[18px] pb-1.5">
            <h2 id="signout-title" className="font-semibold text-[15px] tracking-[-0.01em] text-brand-ink">
              {unsynced ? 'Sign out and lose recent changes?' : "Couldn't sign out"}
            </h2>
            <div id="signout-desc" className="text-[13px] text-muted-1 leading-[1.55] mt-1.5">
              {unsynced ? (
                <p>
                  Some recent changes haven't reached your Drift account yet. Signing out removes them
                  from this browser. To keep them, cancel and wait until Drift shows they're saved, or
                  download the portfolio first.
                </p>
              ) : (
                <p role="alert">Check your connection and try again.</p>
              )}
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-2 px-5 pb-4 pt-3.5">
            <button ref={cancelRef} className={btnGhost} onClick={onClose}>Cancel</button>
            <button className={unsynced ? btnDanger : btnGhost} onClick={finish}>
              {unsynced ? 'Sign out anyway' : 'Try again'}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
