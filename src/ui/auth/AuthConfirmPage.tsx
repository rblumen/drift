// /auth/confirm (spec §5.1, §7; #272): every emailed auth link lands here with
// `token_hash` and `type` (supabase/templates/*.html). main.tsx has already
// taken them out of the address bar (src/sync/urlScrub.ts); this page reads the
// captured copy and, once the person presses the button, exchanges it for a
// session with verifyOtp.
//
//   invite, recovery → /set-password
//   email (sign-in link; signup once Gate 2 opens) → a safe `next`, else home
//   email_change → /profile, with a note
//
// Nothing is verified when the page loads. The link carries only a token, so
// the page can't say whose account it opens, and opening someone else's emailed
// link would otherwise sign you in as them. The page asks first.
//
// A token works once, so each one is verified at most once per page load even
// if React mounts the page twice (StrictMode), the button is pressed twice, or
// the user navigates back.

import { useRef, useState } from 'react';
import type { EmailOtpType } from '@supabase/supabase-js';
import { navigate, type Route } from '../../routes';
import { getSupabase } from '../../sync/supabaseClient';
import { useSession } from '../../sync/session';
import { isMeaningful } from '../../sync/remoteStore';
import { loadState } from '../../store';
import { captureAuthParams, type AuthParams } from '../../sync/urlScrub';
import { AuthShell } from './AuthShell';
import { environmentMessage, MSG, parseConfirmType, routeAfterConfirm, type ConfirmType } from './authLogic';
import { setFlash } from './flash';
import { pendingTotpFactor } from './mfa';
import { Loading, RouteLink, primaryButtonClass } from './controls';

export type ConfirmOutcome =
  | { kind: 'go'; route: Route; flash?: string }
  | { kind: 'emailChangeHalf' }
  | { kind: 'bad'; type: ConfirmType | null; message: string };

const verifications = new Map<string, Promise<ConfirmOutcome>>();

/** Tests only. */
export function resetConfirmCacheForTests(): void {
  verifications.clear();
}

async function verify(params: AuthParams, type: ConfirmType, tokenHash: string): Promise<ConfirmOutcome> {
  try {
    const client = await getSupabase();
    const { data, error } = await client.auth.verifyOtp({ token_hash: tokenHash, type: type as EmailOtpType });
    if (error) return { kind: 'bad', type, message: environmentMessage(error) ?? MSG.badLink };

    if (type === 'email_change') {
      // Secure email change: the first of the two links is accepted without a
      // new session; the change completes when the other link is opened too.
      if (!data.session) return { kind: 'emailChangeHalf' };
      const email = data.user?.email;
      return { kind: 'go', route: 'profile', flash: email ? `Your email address is now ${email}.` : 'Your email address is updated.' };
    }
    if (!data.session) return { kind: 'bad', type, message: MSG.badLink };

    // A sign-in link is only the first step for someone with an authenticator
    // app; the sign-in page asks for the code.
    if (type === 'email' && (await pendingTotpFactor(client))) return { kind: 'go', route: 'sign-in' };
    return { kind: 'go', route: routeAfterConfirm(type, params.next) };
  } catch (err) {
    return { kind: 'bad', type, message: environmentMessage(err) ?? MSG.generic };
  }
}

/** Decide where a confirm link leads, verifying its token at most once. */
export function confirmLink(params: AuthParams): Promise<ConfirmOutcome> {
  const type = parseConfirmType(params.type);
  const tokenHash = params.token_hash;
  if (params.error || params.error_code || !type || !tokenHash) {
    return Promise.resolve({ kind: 'bad', type, message: MSG.badLink });
  }
  let p = verifications.get(tokenHash);
  if (!p) {
    p = verify(params, type, tokenHash);
    verifications.set(tokenHash, p);
  }
  return p;
}

/** What the confirmation screen says for each link type. */
const ASK: Record<ConfirmType, { title: string; lead: string; button: string }> = {
  email: { title: 'Finish signing in to Drift', lead: 'Continue to sign in with the link from your email.', button: 'Sign in' },
  invite: { title: 'Accept your invitation', lead: 'Continue to accept your invitation to Drift and choose a password.', button: 'Accept invitation' },
  recovery: { title: 'Set a new password', lead: 'Continue to choose a new password for your Drift account.', button: 'Continue' },
  email_change: { title: 'Confirm your new email address', lead: 'Continue to confirm the change to your Drift email address.', button: 'Confirm email change' },
};

/** True when this browser holds a guest portfolio the person entered. */
function hasGuestPortfolio(): boolean {
  try {
    const saved = loadState();
    return !!saved && isMeaningful(saved.state);
  } catch {
    return false;
  }
}

export default function AuthConfirmPage() {
  // Read once; main.tsx has already scrubbed the address bar.
  const [params] = useState(() => captureAuthParams());
  const type = parseConfirmType(params.type);
  const unusable = !!(params.error || params.error_code || !type || !params.token_hash);
  const [checking, setChecking] = useState(false);
  const [outcome, setOutcome] = useState<Exclude<ConfirmOutcome, { kind: 'go' }> | null>(
    unusable ? { kind: 'bad', type, message: MSG.badLink } : null,
  );
  const started = useRef(false);
  const session = useSession();
  const [guestPortfolio] = useState(hasGuestPortfolio);

  function proceed() {
    if (started.current) return;
    started.current = true;
    setChecking(true);
    void confirmLink(params).then(result => {
      if (result.kind === 'go') {
        if (result.flash) setFlash(result.flash);
        navigate(result.route, { replace: true });
      } else {
        setChecking(false);
        setOutcome(result);
      }
    });
  }

  if (!outcome && type) {
    if (checking) {
      return <AuthShell title="Confirming…"><Loading label="Checking your link…" /></AuthShell>;
    }
    const ask = ASK[type];
    return (
      <AuthShell title={ask.title}>
        <p>{ask.lead}</p>
        <p className="mt-3">Continue only if you requested this email yourself.</p>
        {session.status === 'signedIn' && (
          <p className="mt-3">You're already signed in on this browser. Continuing replaces that session.</p>
        )}
        {guestPortfolio && (
          <p className="mt-3">
            This browser has a saved portfolio. Signing in will offer to upload it to your account or replace it.
          </p>
        )}
        <p className="mt-5">
          <button type="button" className={primaryButtonClass} onClick={proceed}>{ask.button}</button>
        </p>
      </AuthShell>
    );
  }

  if (!outcome) return null;

  if (outcome.kind === 'emailChangeHalf') {
    return (
      <AuthShell title="One more step">
        <p>
          This address is confirmed. To finish changing your email, open the link we sent to your other address.
        </p>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="This link didn't work">
      <p>{outcome.message}</p>
      <p className="mt-4">
        {outcome.type === 'invite'
          ? 'Invitation links expire after 1 hour. Ask for a new invitation, or if you already set a password, sign in.'
          : 'Links work once and expire after 1 hour. You can request a new one from the sign-in page.'}
      </p>
      <p className="mt-5">
        <RouteLink to="sign-in">{outcome.type === 'invite' ? 'Go to sign in' : 'Request a new link'}</RouteLink>
      </p>
    </AuthShell>
  );
}
