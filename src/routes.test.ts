import { describe, expect, it } from 'vitest';
import { AUTH_ROUTES, ROUTE_PATHS, routeFor } from './routes';
import { analyticsUrl, scrubAnalyticsEvent } from './analytics';

describe('routeFor', () => {
  it('maps each known path, ignoring a trailing slash', () => {
    for (const [route, path] of Object.entries(ROUTE_PATHS)) {
      expect(routeFor(path)).toBe(route);
      if (path !== '/') expect(routeFor(`${path}/`)).toBe(route);
    }
  });

  it('unknown paths are the home page', () => {
    expect(routeFor('/nope')).toBe('home');
    expect(routeFor('/auth')).toBe('home');
  });

  it('the waitlist does not load the Supabase client', () => {
    expect(AUTH_ROUTES.has('waitlist')).toBe(false);
    expect(AUTH_ROUTES.has('home')).toBe(false);
    expect(AUTH_ROUTES.has('sign-in')).toBe(true);
  });
});

describe('analytics URL', () => {
  it('reports every page as the site root, without query or hash', () => {
    expect(analyticsUrl('https://drift.bayleaflabs.com/auth/confirm?token_hash=x&type=email#a=b'))
      .toBe('https://drift.bayleaflabs.com/');
    expect(analyticsUrl('https://drift.bayleaflabs.com/?demo')).toBe('https://drift.bayleaflabs.com/');
  });

  it('keeps the rest of the event', () => {
    expect(scrubAnalyticsEvent({ type: 'pageview', url: 'https://x.test/waitlist?ref=1' }))
      .toEqual({ type: 'pageview', url: 'https://x.test/' });
  });

  it('an unparseable URL becomes "/"', () => {
    expect(analyticsUrl('not a url')).toBe('/');
  });
});
