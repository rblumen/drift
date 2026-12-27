// Page addresses (M4). No router library: a handful of fixed paths, read from
// window.location and changed with history.pushState. vercel.json already serves
// index.html for every non-API path.

import { useSyncExternalStore } from 'react';

export type Route = 'home' | 'sign-in' | 'auth-confirm' | 'set-password' | 'waitlist' | 'profile' | 'terms' | 'privacy';

export const ROUTE_PATHS: Record<Route, string> = {
  home: '/',
  'sign-in': '/sign-in',
  'auth-confirm': '/auth/confirm',
  'set-password': '/set-password',
  waitlist: '/waitlist',
  profile: '/profile',
  terms: '/terms',
  privacy: '/privacy',
};

/** Routes that need the Supabase client (and so load it). The waitlist posts to
 *  Drift's own API and doesn't; the terms and privacy pages are static. */
export const AUTH_ROUTES: ReadonlySet<Route> = new Set(['sign-in', 'auth-confirm', 'set-password', 'profile']);

const BY_PATH = new Map<string, Route>(
  (Object.entries(ROUTE_PATHS) as [Route, string][]).map(([route, path]) => [path, route]),
);

/** The route for a pathname. Trailing slashes are ignored; unknown paths are
 *  the home page, as they were before routes existed. */
export function routeFor(pathname: string): Route {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return BY_PATH.get(path) ?? 'home';
}

const ROUTE_CHANGE = 'drift:routechange';

/** Go to a route without reloading. Query and hash are not carried. */
export function navigate(route: Route, opts: { replace?: boolean } = {}): void {
  const path = ROUTE_PATHS[route];
  if (opts.replace) window.history.replaceState({}, '', path);
  else window.history.pushState({}, '', path);
  window.dispatchEvent(new Event(ROUTE_CHANGE));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange);
  window.addEventListener(ROUTE_CHANGE, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(ROUTE_CHANGE, onChange);
  };
}

function currentRoute(): Route {
  return routeFor(window.location.pathname);
}

export function useRoute(): Route {
  return useSyncExternalStore(subscribe, currentRoute, currentRoute);
}
