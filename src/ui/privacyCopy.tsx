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
  return <>{useIsSignedInOrLoading() ? 'Signed in — saved to your Drift account.' : 'Private by default — nothing leaves your browser.'}</>;
}

/** Overview panel footnote. */
export function OverviewPrivacyNote() {
  return (
    <>
      {useIsSignedInOrLoading()
        ? 'Signed in — your portfolio is saved to your Drift account so it follows you across devices. Analytics never see your holdings, amounts, or tickers. No cookies.'
        : 'Private by default — all computation runs in your browser; your financial data never leaves it. No cookies, no personal data.'}
    </>
  );
}

/** App footer tagline. */
export function FooterPrivacyNote() {
  return <>{useIsSignedInOrLoading() ? 'Saved to your Drift account' : 'All computation is local'}</>;
}

/** Render `guest` only for visitors who are not signed in (landing page). */
export function GuestOnly({ children, signedIn = null }: { children: ReactNode; signedIn?: ReactNode }) {
  return <>{useIsSignedInOrLoading() ? signedIn : children}</>;
}
