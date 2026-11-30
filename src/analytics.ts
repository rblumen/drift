// What Vercel Web Analytics may see (spec-account-linking §8: "<Analytics
// beforeSend> drops query strings and hashes; reported path stays `/`").
//
// Every page view is reported as the site root: no path, no query, no hash. Auth
// tokens are already gone from the address bar (src/sync/urlScrub.ts); this is
// the second layer, and it also keeps the sign-in pages' existence and any
// future query parameters out of analytics.

export interface AnalyticsEventLike {
  url: string;
}

export function analyticsUrl(url: string): string {
  try {
    return `${new URL(url).origin}/`;
  } catch {
    return '/';
  }
}

export function scrubAnalyticsEvent<E extends AnalyticsEventLike>(event: E): E {
  return { ...event, url: analyticsUrl(event.url) };
}
