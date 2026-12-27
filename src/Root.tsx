// Top of the component tree (M4): picks the guest app or one of the new pages by
// path, and mounts analytics once for all of them.
//
// The new pages are lazy chunks, so guest visitors don't download them. Going to
// an auth route starts the session store, which loads the Supabase client; the
// home page never does unless this browser already has a stored session.

import { lazy, Suspense, useEffect } from 'react';
import { Analytics } from '@vercel/analytics/react';
import App from './App';
import { AUTH_ROUTES, useRoute, type Route } from './routes';
import { startSession } from './sync/session';
import { scrubAnalyticsEvent } from './analytics';

const PAGES: Record<Exclude<Route, 'home'>, ReturnType<typeof lazy>> = {
  'sign-in': lazy(() => import('./ui/auth/SignInPage')),
  'auth-confirm': lazy(() => import('./ui/auth/AuthConfirmPage')),
  'set-password': lazy(() => import('./ui/auth/SetPasswordPage')),
  profile: lazy(() => import('./ui/auth/ProfilePage')),
  waitlist: lazy(() => import('./ui/waitlist/WaitlistPage')),
  terms: lazy(() => import('./ui/legal/LegalPage').then(m => ({ default: m.TermsPage }))),
  privacy: lazy(() => import('./ui/legal/LegalPage').then(m => ({ default: m.PrivacyPage }))),
};

export default function Root() {
  const route = useRoute();

  useEffect(() => {
    if (AUTH_ROUTES.has(route)) void startSession();
  }, [route]);

  const Page = route === 'home' ? null : PAGES[route];

  return (
    <>
      {Page ? (
        <Suspense fallback={<div className="min-h-screen bg-paper" />}>
          <Page />
        </Suspense>
      ) : (
        <App />
      )}
      {/*
        Anonymous, cookieless traffic analytics (aggregate page views only),
        moved here from App.tsx so every page, including the landing page, is
        counted once. INVARIANT: no portfolio, account, or PII data may ever
        reach analytics; every view is reported as "/" (src/analytics.ts). Never
        add custom events carrying holdings, dollar amounts, or account details.
        See CLAUDE.md and issue #168.
      */}
      <Analytics beforeSend={scrubAnalyticsEvent} />
    </>
  );
}
