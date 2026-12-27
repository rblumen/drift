// The terms acceptance gate (spec §5.11, #460). Signed in, on first sign-in and
// whenever either document's version changes, the user accepts the Beta Terms and
// Privacy Notice before continuing. Off while the documents are drafts
// (src/legal/versions.ts). Profile stays reachable, so deleting a profile never
// needs acceptance.
import { useEffect, useId, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { acceptedVersion, isDraft, needsAcceptance } from '../../legal/versions';
import { acceptTerms, fetchAcceptedTerms } from '../../sync/termsApi';
import { getSupabase } from '../../sync/supabaseClient';
import { signOut } from '../../sync/session';
import { Modal } from '../Modal';
import { navigate } from '../../routes';
import { btnGhost, btnPrimary } from '../buttons';

export const termsGateDeps = {
  client: (): Promise<SupabaseClient> => getSupabase(),
  draft: () => isDraft(),
  version: () => acceptedVersion(),
  signOut: () => signOut(),
};

type State = 'checking' | 'ok' | 'needed' | 'error';

export function TermsGate({ userId }: { userId: string | null }) {
  const [state, setState] = useState<State>('checking');
  const [stored, setStored] = useState<string | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const titleId = useId();
  const draft = termsGateDeps.draft();

  useEffect(() => {
    if (!userId || draft) return;
    let live = true;
    setState('checking');
    void (async () => {
      try {
        const v = await fetchAcceptedTerms(await termsGateDeps.client(), userId);
        if (!live) return;
        setStored(v);
        setState(needsAcceptance(v, termsGateDeps.version(), false) ? 'needed' : 'ok');
      } catch {
        if (live) setState('error');
      }
    })();
    return () => { live = false; };
  }, [userId, draft]);

  if (!userId || draft || state === 'ok' || state === 'checking') return null;

  async function accept() {
    if (!userId) return;
    setBusy(true);
    setMessage(null);
    try {
      await acceptTerms(await termsGateDeps.client(), userId, termsGateDeps.version());
      setState('ok');
    } catch {
      setMessage("Couldn't save that. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  const changed = stored !== null;
  const link = 'text-brand underline underline-offset-2';
  return (
    <Modal role="alertdialog" titleId={titleId} cardClassName="max-w-md"
      title={state === 'error' ? "Couldn't check Drift's terms" : changed ? "Drift's terms have changed" : 'Before you continue'}
      actions={state === 'error' ? (
        <>
          <button type="button" className={`${btnGhost} min-h-[44px]`} onClick={() => void termsGateDeps.signOut()}>Sign out</button>
          <button type="button" className={`${btnPrimary} min-h-[44px]`} onClick={() => window.location.reload()}>Try again</button>
        </>
      ) : (
        <>
          <button type="button" className={`${btnGhost} min-h-[44px]`} onClick={() => void termsGateDeps.signOut()}>Sign out</button>
          <button type="button" className={`${btnPrimary} min-h-[44px]`} disabled={!agreed || busy} onClick={() => void accept()}>
            {busy ? 'Saving…' : 'Accept and continue'}
          </button>
        </>
      )}>
      {state === 'error' ? (
        <p>Drift needs to confirm you've accepted its terms before you continue. Check your connection and try again.</p>
      ) : (
        <>
          <p>
            {changed ? 'Please read the updated ' : 'To use Drift signed in, please read and accept the '}
            <a href="/terms" target="_blank" rel="noopener" className={link}>Beta Terms</a> and{' '}
            <a href="/privacy" target="_blank" rel="noopener" className={link}>Privacy Notice</a>.
            {' '}Signed in, Drift stores your portfolio and linked holdings on its servers, and the people who maintain Drift can read them for support, with each read logged.
          </p>
          <label className="mt-3 flex min-h-[44px] items-center gap-2 text-ink">
            <input type="checkbox" checked={agreed} onChange={e => setAgreed(e.target.checked)} className="h-5 w-5" />
            I agree to the Beta Terms and Privacy Notice.
          </label>
          {message && <p role="alert" className="mt-2 text-danger">{message}</p>}
          <p className="mt-2 text-[12px] text-muted-3">
            Rather not? You can sign out, or go to{' '}
            <a href="/profile" className={link} onClick={e => { e.preventDefault(); navigate('profile'); }}>Profile</a>
            {' '}to delete your Drift user profile.
          </p>
        </>
      )}
    </Modal>
  );
}
