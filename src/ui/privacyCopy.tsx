// Privacy wording that depends on the mode (spec-account-linking §8, M4 exit check:
// no screen a signed-in user can see says their data never leaves the browser).
//
// Guest mode keeps its promise word for word; signed-in mode says where the data
// lives. Each component takes the guest text as children so the call sites keep
// their own styling and the phrases stay next to the UI they belong to.
// Imports only the session store, which never loads supabase-js.

import type { ReactNode } from 'react';
import { useSession } from '../sync/session';

/** True once a session is confirmed. While it is still loading we show the
 *  guest wording only if the visitor is a guest, so a returning signed-in user
 *  never sees a promise that is false for them: 'loading' counts as signed in. */
export function useIsSignedInOrLoading(): boolean {
  return useSession().status !== 'guest';
}

/** Workflow rail footer line. */
export function RailPrivacyNote() {
  return <>{useIsSignedInOrLoading() ? 'Signed in — saved to your Drift account.' : 'Guest Mode is fully private: no data leaves your browser.'}</>;
}

/** Overview panel footnote. */
export function OverviewPrivacyNote() {
  return (
    <>
      {useIsSignedInOrLoading()
        ? 'Signed in: portfolio is saved to your Drift account so it follows you across devices. Analytics never see your holdings, amounts, or tickers. No cookies.'
        : 'Guest Mode is fully private: all computation runs locally in your browser; financial data never leaves it. No cookies, no personal data collection.'}
    </>
  );
}

/** App footer tagline. */
export function FooterPrivacyNote() {
  return <>{useIsSignedInOrLoading() ? 'Saved to your Drift account' : 'All computation is local'}</>;
}

/** Text for the Share buttons. The guest wording is a true statement about guest
 *  mode only; a signed-in user's portfolio is saved to their Drift account (#311). */
export function shareText(signedIn: boolean): string {
  return signedIn
    ? 'Drift — free DIY portfolio rebalancer. Free to try as a guest.'
    : 'Drift — free DIY portfolio rebalancer. Runs entirely in your browser, no account needed.';
}

/** Render `guest` only for visitors who are not signed in (landing page). */
export function GuestOnly({ children, signedIn = null }: { children: ReactNode; signedIn?: ReactNode }) {
  return <>{useIsSignedInOrLoading() ? signedIn : children}</>;
}
