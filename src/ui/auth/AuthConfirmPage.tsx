// /auth/confirm (spec §5.1, §7; #272): every emailed auth link lands here with
// `token_hash` and `type` (supabase/templates/*.html). main.tsx has already
// taken them out of the address bar (src/sync/urlScrub.ts); this page reads the
// captured copy and exchanges it for a session with verifyOtp.
//
//   invite, recovery → /set-password
//   email (sign-in link; signup once Gate 2 opens) → a safe `next`, else home
//   email_change → /profile, with a note
//
// A token works once, so each one is verified at most once per page load even
// if React mounts the page twice (StrictMode) or the user navigates back.

import { useEffect, useState } from 'react';
import type { EmailOtpType } from '@supabase/supabase-js';
import { navigate, type Route } from '../../routes';
import { getSupabase } from '../../sync/supabaseClient';
import { captureAuthParams, type AuthParams } from '../../sync/urlScrub';
import { AuthShell } from './AuthShell';
import { environmentMessage, MSG, parseConfirmType, routeAfterConfirm, type ConfirmType } from './authLogic';
import { setFlash } from './flash';
import { pendingTotpFactor } from './mfa';
import { Loading, RouteLink } from './controls';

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

export default function AuthConfirmPage() {
  const [outcome, setOutcome] = useState<Exclude<ConfirmOutcome, { kind: 'go' }> | null>(null);

  useEffect(() => {
    let live = true;
    void confirmLink(captureAuthParams()).then(result => {
      if (!live) return;
      if (result.kind === 'go') {
        if (result.flash) setFlash(result.flash);
        navigate(result.route, { replace: true });
      } else {
        setOutcome(result);
      }
    });
    return () => { live = false; };
  }, []);

  if (!outcome) {
    return <AuthShell title="Confirming…"><Loading label="Checking your link…" /></AuthShell>;
  }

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
