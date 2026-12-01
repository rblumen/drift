import { describe, expect, it } from 'vitest';
import {
  emailRedirectBase, environmentMessage, normalizeTotp, parseConfirmType, passwordProblem,
  passwordUpdateMessage, routeAfterConfirm, safeNextRoute,
} from './authLogic';

describe('safeNextRoute', () => {
  it('accepts exact same-origin paths from the allowlist', () => {
    expect(safeNextRoute('/')).toBe('home');
    expect(safeNextRoute('/profile')).toBe('profile');
    expect(safeNextRoute('/profile/')).toBe('profile');
    expect(safeNextRoute('/waitlist')).toBe('waitlist');
  });

  it.each([
    '//evil.com',
    '//evil.com/profile',
    'https://evil.com',
    'https://drift.bayleaflabs.com/profile',
    'http:/profile',
    'javascript:alert(1)',
    '/\\evil.com',
    '\\\\evil.com',
    '/%2F%2Fevil.com',
    '/profile?x=1',
    '/profile#x',
    '/@evil.com',
    'profile',
    '/unknown',
    '/sign-in',
    '/auth/confirm',
    '/set-password',
    '/api/v1/health',
    ' /profile',
    '',
  ])('rejects %j', next => {
    expect(safeNextRoute(next)).toBeNull();
  });

  it('rejects missing values', () => {
    expect(safeNextRoute(undefined)).toBeNull();
    expect(safeNextRoute(null)).toBeNull();
  });
});

describe('routeAfterConfirm', () => {
  it('sends invite and recovery to set-password whatever next says', () => {
    expect(routeAfterConfirm('invite', '/profile')).toBe('set-password');
    expect(routeAfterConfirm('recovery')).toBe('set-password');
  });
  it('sends an email change to profile', () => {
    expect(routeAfterConfirm('email_change', '/')).toBe('profile');
  });
  it('sends a sign-in link home, or to a safe next', () => {
    expect(routeAfterConfirm('email')).toBe('home');
    expect(routeAfterConfirm('email', '/profile')).toBe('profile');
    expect(routeAfterConfirm('email', '//evil.com')).toBe('home');
    expect(routeAfterConfirm('email', 'https://evil.com')).toBe('home');
  });
});

describe('parseConfirmType', () => {
  it('accepts only the template types', () => {
    expect(parseConfirmType('email')).toBe('email');
    expect(parseConfirmType('invite')).toBe('invite');
    expect(parseConfirmType('recovery')).toBe('recovery');
    expect(parseConfirmType('email_change')).toBe('email_change');
    expect(parseConfirmType('sms')).toBeNull();
    expect(parseConfirmType('')).toBeNull();
    expect(parseConfirmType(undefined)).toBeNull();
  });
});

describe('passwords and codes', () => {
  it('requires 10 characters and a match', () => {
    expect(passwordProblem('short', 'short')).toMatch(/at least 10/);
    expect(passwordProblem('long-enough-1', 'long-enough-2')).toMatch(/don't match/);
    expect(passwordProblem('long-enough-1', 'long-enough-1')).toBeNull();
  });

  it('rewords Supabase password errors', () => {
    expect(passwordUpdateMessage({ code: 'weak_password' })).toMatch(/stronger/);
    expect(passwordUpdateMessage({ code: 'same_password' })).toMatch(/different/);
    expect(passwordUpdateMessage({ code: 'something_else' })).toBe('Something went wrong. Try again.');
  });

  it('normalizes a 6-digit code', () => {
    expect(normalizeTotp('123 456')).toBe('123456');
    expect(normalizeTotp('12345')).toBeNull();
    expect(normalizeTotp('abcdef')).toBeNull();
  });
});

describe('environmentMessage', () => {
  it('names offline, rate limits, and guest-only builds, and nothing else', () => {
    expect(environmentMessage({ code: 'supabase_not_configured' })).toMatch(/isn't available/);
    expect(environmentMessage({ code: 'over_email_send_rate_limit' })).toMatch(/Too many/);
    expect(environmentMessage({ name: 'AuthRetryableFetchError' })).toMatch(/Couldn't reach/);
    expect(environmentMessage({ code: 'invalid_credentials' })).toBeNull();
    expect(environmentMessage({ code: 'user_not_found' })).toBeNull();
  });
});

describe('emailRedirectBase', () => {
  it("is the page's origin with no path", () => {
    expect(emailRedirectBase({ origin: 'https://drift.bayleaflabs.com' })).toBe('https://drift.bayleaflabs.com');
    expect(emailRedirectBase({ origin: 'https://drift-git-x-team.vercel.app' })).toBe('https://drift-git-x-team.vercel.app');
  });
});

describe('totpIssuer', () => {
  it('names production plainly and everything else as staging', async () => {
    const { totpIssuer } = await import('./mfa');
    expect(totpIssuer('drift.bayleaflabs.com')).toBe('Drift');
    expect(totpIssuer('localhost')).toBe('[staging] Drift');
    expect(totpIssuer('drift-git-main-team.vercel.app')).toBe('[staging] Drift');
  });
});
