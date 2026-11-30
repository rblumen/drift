// Sign out, and choose whether this browser keeps a copy of the portfolio
// (M4 follow-up, #272). Used by the account menu and the Profile page.
//
// Signing out always ends this device's session. The portfolio stays in the
// Drift account either way; the choice is only about the offline copy kept in
// this browser's storage, which a shared or public computer shouldn't keep.
// Both paths finish with a full page load of "/", so nothing from the signed-in
// session stays in memory.

import { useEffect, useRef, useState } from 'react';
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

export function SignOutDialog({ open, onClose }: Props) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [unsynced, setUnsynced] = useState(false);

  useEffect(() => {
    if (!open) return;
    setBusy(false);
    setFailed(false);
    setUnsynced(hasUnsyncedLocalEdits());
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const finish = (removeCopy: boolean) => {
    setBusy(true);
    setFailed(false);
    signOut()
      .then(() => {
        if (removeCopy) clearLocalPortfolio();
        afterSignOut.go();
      })
      .catch(() => { setBusy(false); setFailed(true); });
  };

  return (
    <>
      <div aria-hidden="true" onClick={busy ? undefined : onClose} className="fixed inset-0 z-40 bg-[rgba(17,22,29,0.34)]" />
      <div className="fixed inset-0 z-50 flex items-center justify-center px-4" onClick={busy ? undefined : onClose}>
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
              Sign out of Drift?
            </h2>
            <div id="signout-desc" className="text-[13px] text-muted-1 leading-[1.55] mt-1.5 space-y-2">
              <p>
                Your portfolio stays saved to your Drift account. This browser also keeps a copy so
                Drift works offline. Remove it if other people use this computer.
              </p>
              {unsynced && (
                <p className="text-warn">
                  Some recent changes haven't reached your account yet. Removing this browser's copy
                  would lose them.
                </p>
              )}
              {failed && <p className="text-danger" role="alert">Couldn't sign out. Please try again.</p>}
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-2 px-5 pb-4 pt-3.5">
            <button ref={cancelRef} className={btnGhost} disabled={busy} onClick={onClose}>Cancel</button>
            <button className={btnGhost} disabled={busy} onClick={() => finish(false)}>Keep copy and sign out</button>
            <button className={btnDanger} disabled={busy} onClick={() => finish(true)}>Remove copy and sign out</button>
          </div>
        </div>
      </div>
    </>
  );
}
