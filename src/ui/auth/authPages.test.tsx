// @vitest-environment jsdom
//
// M4 auth pages (#272) against a fake Supabase client. Synthetic values only.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../sync/supabaseClient', async importOriginal => ({
  ...(await importOriginal<typeof import('../../sync/supabaseClient')>()),
  getSupabase: vi.fn(),
}));

import { getSupabase } from '../../sync/supabaseClient';
import { DEFAULT_APP_STATE } from '../../store';
import { resetSessionForTests, startSession } from '../../sync/session';
import { resetCapturedAuthParamsForTests } from '../../sync/urlScrub';
import SignInPage from './SignInPage';
import AuthConfirmPage, { resetConfirmCacheForTests } from './AuthConfirmPage';
import SetPasswordPage from './SetPasswordPage';
import ProfilePage from './ProfilePage';
import { afterSignOut } from '../account/SignOutDialog';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const EMAIL = 'pat@example.com';
const SESSION = { user: { id: 'user-1', email: EMAIL } };
const ok = <T,>(data: T) => ({ data, error: null });
const fail = (code: string) => ({ data: { user: null, session: null }, error: { name: 'AuthApiError', code, message: code } });

function makeClient() {
  const auth = {
    getSession: vi.fn(async () => ok({ session: null as unknown })),
    onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe() {} } } })),
    signInWithPassword: vi.fn(async () => ok({ user: SESSION.user, session: SESSION })),
    signInWithOtp: vi.fn(async () => ok({ user: null, session: null })),
    resetPasswordForEmail: vi.fn(async () => ok({})),
    verifyOtp: vi.fn(async () => ok({ user: SESSION.user as unknown, session: SESSION as unknown })),
    updateUser: vi.fn(async (_attrs: unknown) => ok({ user: SESSION.user }) as unknown),
    reauthenticate: vi.fn(async () => ok({ user: null, session: null })),
    signOut: vi.fn(async () => ({ error: null })),
    refreshSession: vi.fn(async () => ok({ session: SESSION })),
    mfa: {
      getAuthenticatorAssuranceLevel: vi.fn(async () => ok({ currentLevel: 'aal1', nextLevel: 'aal1' })),
      listFactors: vi.fn(async () => ok({ all: [] as unknown[], totp: [] as unknown[] })),
      challengeAndVerify: vi.fn(async () => ok({})),
      enroll: vi.fn(async () => ok({
        id: 'factor-new',
        type: 'totp',
        totp: {
          qr_code: 'data:image/svg+xml;utf-8,<svg xmlns="http://www.w3.org/2000/svg" width="21" height="21"><rect x="0" y="0" width="7" height="7" style="fill:black" onclick="alert(1)"/><script>alert(1)</script></svg>',
          secret: 'JBSWY3DPEHPK3PXP',
          uri: 'otpauth://totp/Drift:pat@example.com?secret=JBSWY3DPEHPK3PXP',
        },
      })),
      unenroll: vi.fn(async () => ok({})),
    },
  };
  return { auth };
}

/** The signed-in user has a verified authenticator app and this session is aal1. */
function withTotp(client: ReturnType<typeof makeClient>) {
  client.auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue(ok({ currentLevel: 'aal1', nextLevel: 'aal2' }));
  const factor = { id: 'factor-1', factor_type: 'totp', status: 'verified', created_at: '2026-11-01T00:00:00Z' };
  client.auth.mfa.listFactors.mockResolvedValue(ok({ all: [factor], totp: [factor] }));
}

let client: ReturnType<typeof makeClient>;
let container: HTMLDivElement;
let root: Root | null = null;

async function flush() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

async function render(el: ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(el); });
  await flush();
}

async function signedIn() {
  client.auth.getSession.mockResolvedValue(ok({ session: SESSION }));
  resetSessionForTests({ getClient: async () => client as never, hasStored: () => true });
  await startSession();
}

function setPath(url: string) {
  window.history.replaceState({}, '', url);
  resetCapturedAuthParamsForTests();
}

function input(label: string): HTMLInputElement {
  const l = [...container.querySelectorAll('label')].find(x => x.textContent === label);
  if (!l) throw new Error(`No field labelled ${label}`);
  return document.getElementById(l.htmlFor) as HTMLInputElement;
}

async function type(label: string, value: string) {
  const el = input(label);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function button(text: string): HTMLButtonElement {
  const b = [...container.querySelectorAll('button')].find(x => x.textContent === text);
  if (!b) throw new Error(`No button ${text}: ${[...container.querySelectorAll('button')].map(x => x.textContent).join(', ')}`);
  return b;
}

async function click(text: string) {
  await act(async () => { button(text).click(); });
  await flush();
}

const alertText = () => container.querySelector('[role="alert"]')?.textContent ?? null;
const statusText = () => [...container.querySelectorAll('[role="status"]')].map(x => x.textContent).join(' ');

beforeEach(() => {
  client = makeClient();
  vi.mocked(getSupabase).mockImplementation(async () => client as never);
  resetSessionForTests({ getClient: async () => client as never, hasStored: () => false });
  resetConfirmCacheForTests();
  setPath('/');
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  resetSessionForTests();
});

describe('sign-in page', () => {
  beforeEach(() => setPath('/sign-in'));

  it('signs in with a password and goes home', async () => {
    await render(<SignInPage />);
    await type('Email', `  ${EMAIL} `);
    await type('Password', 'correct horse battery');
    await click('Sign in');
    expect(client.auth.signInWithPassword).toHaveBeenCalledWith({ email: EMAIL, password: 'correct horse battery' });
    expect(window.location.pathname).toBe('/');
  });

  it('a wrong password gets the generic message', async () => {
    client.auth.signInWithPassword.mockResolvedValue(fail('invalid_credentials') as never);
    await render(<SignInPage />);
    await type('Email', EMAIL);
    await type('Password', 'wrong password');
    await click('Sign in');
    expect(alertText()).toBe('Check your email and password.');
    expect(window.location.pathname).toBe('/sign-in');
  });

  it('asks for the authenticator code when the user has TOTP on', async () => {
    withTotp(client);
    await render(<SignInPage />);
    await type('Email', EMAIL);
    await type('Password', 'correct horse battery');
    await click('Sign in');
    expect(window.location.pathname).toBe('/sign-in');
    expect(input('Authentication code').getAttribute('autocomplete')).toBe('one-time-code');

    client.auth.mfa.challengeAndVerify.mockResolvedValueOnce(fail('mfa_verification_failed') as never);
    await type('Authentication code', '000000');
    await click('Verify');
    expect(alertText()).toMatch(/That code didn't work/);

    await type('Authentication code', '123 456');
    await click('Verify');
    expect(client.auth.mfa.challengeAndVerify).toHaveBeenLastCalledWith({ factorId: 'factor-1', code: '123456' });
    expect(window.location.pathname).toBe('/');
  });

  it('an aal1 session arriving here (e.g. from a sign-in link) gets the code prompt', async () => {
    withTotp(client);
    await signedIn();
    await render(<SignInPage />);
    expect(input('Authentication code')).toBeTruthy();
  });

  it('sign-in link: no new users, redirect to this origin, and the same answer either way', async () => {
    await render(<SignInPage />);
    await type('Email', EMAIL);
    await click('Email me a sign-in link');
    expect(client.auth.signInWithOtp).toHaveBeenCalledWith({
      email: EMAIL,
      options: { shouldCreateUser: false, emailRedirectTo: window.location.origin },
    });
    expect(statusText()).toMatch(/If that address has an account, a link is on its way/);

    client.auth.signInWithOtp.mockResolvedValue(fail('otp_disabled') as never);
    await type('Email', 'nobody@example.com');
    await click('Email me a sign-in link');
    expect(alertText()).toBeNull();
    expect(statusText()).toMatch(/If that address has an account, a link is on its way/);
  });

  it('forgot password sends a reset link to this origin', async () => {
    await render(<SignInPage />);
    await click('Forgot password?');
    expect(alertText()).toMatch(/Enter your email/);
    await type('Email', EMAIL);
    await click('Forgot password?');
    expect(client.auth.resetPasswordForEmail).toHaveBeenCalledWith(EMAIL, { redirectTo: window.location.origin });
    expect(statusText()).toMatch(/If that address has an account/);
  });

  it('says sign-in is invite-only and links to the waitlist', async () => {
    await render(<SignInPage />);
    expect(container.textContent).toMatch(/invite-only during the alpha/);
    const link = [...container.querySelectorAll('a')].find(a => a.textContent === 'Tell me when the beta opens');
    expect(link?.getAttribute('href')).toBe('/waitlist');
    expect(input('Email').getAttribute('autocomplete')).toBe('email');
    expect(input('Password').getAttribute('autocomplete')).toBe('current-password');
  });
});

describe('/auth/confirm', () => {
  /** Open the link, then press the button as a person would. */
  async function confirm(query: string, buttonText = 'Continue') {
    setPath(`/auth/confirm?${query}`);
    await render(<AuthConfirmPage />);
    await click(buttonText);
  }

  /** Open the link and stop at the confirmation screen. */
  async function open(query: string) {
    setPath(`/auth/confirm?${query}`);
    await render(<AuthConfirmPage />);
  }

  const BUTTON: Record<string, string> = {
    email: 'Sign in',
    invite: 'Accept invitation',
    recovery: 'Continue',
    email_change: 'Confirm email change',
  };
  const go = (query: string) => {
    const type = new URLSearchParams(query).get('type') ?? '';
    return confirm(query, BUTTON[type]);
  };

  it.each([
    ['invite', '/set-password'],
    ['recovery', '/set-password'],
    ['email', '/'],
    ['email_change', '/profile'],
  ])('type=%s goes to %s after the button is pressed', async (type, path) => {
    await go(`token_hash=pkce_abc&type=${type}`);
    expect(client.auth.verifyOtp).toHaveBeenCalledTimes(1);
    expect(client.auth.verifyOtp).toHaveBeenCalledWith({ token_hash: 'pkce_abc', type });
    expect(window.location.pathname).toBe(path);
  });

  it.each([
    ['email', 'Finish signing in to Drift', 'Sign in'],
    ['invite', 'Accept your invitation', 'Accept invitation'],
    ['recovery', 'Set a new password', 'Continue'],
    ['email_change', 'Confirm your new email address', 'Confirm email change'],
  ])('type=%s asks first and does not verify on load', async (type, title, buttonText) => {
    await open(`token_hash=pkce_${type}&type=${type}`);
    expect(client.auth.verifyOtp).not.toHaveBeenCalled();
    expect(container.querySelector('h1')?.textContent).toBe(title);
    expect(container.textContent).toMatch(/only if you requested this email yourself/);
    expect(button(buttonText)).toBeTruthy();
    expect(window.location.pathname).toBe('/auth/confirm');
    expect(window.location.search).toBe('');
  });

  it('verifies only after the click, and a double click verifies once', async () => {
    await open('token_hash=dbl&type=recovery');
    expect(client.auth.verifyOtp).not.toHaveBeenCalled();
    await act(async () => {
      const b = button('Continue');
      b.click();
      b.click();
    });
    await flush();
    expect(client.auth.verifyOtp).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/set-password');
  });

  it('says so when this browser has a saved portfolio or a signed-in session', async () => {
    await open('token_hash=plain&type=email');
    expect(container.textContent).not.toMatch(/saved portfolio/);
    expect(container.textContent).not.toMatch(/already signed in/);
    act(() => root?.unmount());
    container.remove();

    localStorage.setItem('rebalancer-v1', JSON.stringify({ ...DEFAULT_APP_STATE, freeCash: 1234 }));
    try {
      await open('token_hash=guest&type=email');
      expect(container.textContent).toMatch(/This browser has a saved portfolio\. Signing in will offer to upload it to your account or replace it\./);
      expect(client.auth.verifyOtp).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem('rebalancer-v1');
    }
    act(() => root?.unmount());
    container.remove();

    await signedIn();
    await open('token_hash=again&type=email');
    expect(container.textContent).toMatch(/already signed in on this browser/);
  });

  it('honors a safe next for sign-in links only', async () => {
    await go('token_hash=t1&type=email&next=%2Fprofile');
    expect(window.location.pathname).toBe('/profile');
    await go('token_hash=t2&type=email&next=%2F%2Fevil.com');
    expect(window.location.pathname).toBe('/');
    await go('token_hash=t3&type=email&next=https%3A%2F%2Fevil.com%2Fprofile');
    expect(window.location.pathname).toBe('/');
    await go('token_hash=t4&type=recovery&next=%2Fprofile');
    expect(window.location.pathname).toBe('/set-password');
  });

  it('a sign-in link for a TOTP user goes to the code prompt', async () => {
    withTotp(client);
    await go('token_hash=t1&type=email');
    expect(window.location.pathname).toBe('/sign-in');
  });

  it('an expired or used token says so and offers a new link', async () => {
    client.auth.verifyOtp.mockResolvedValue(fail('otp_expired') as never);
    await go('token_hash=old&type=recovery');
    expect(window.location.pathname).toBe('/auth/confirm');
    expect(container.textContent).toMatch(/expired or was already used/);
    const link = [...container.querySelectorAll('a')].find(a => a.textContent === 'Request a new link');
    expect(link?.getAttribute('href')).toBe('/sign-in');
  });

  it.each([
    ['missing token', 'type=email'],
    ['missing type', 'token_hash=abc'],
    ['unknown type', 'token_hash=abc&type=sms'],
    ['error from Supabase', 'error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid'],
  ])('%s: no verify call, a clear message', async (_name, query) => {
    await open(query);
    expect(client.auth.verifyOtp).not.toHaveBeenCalled();
    expect(container.textContent).toMatch(/expired or was already used/);
  });

  it('verifies a token once even when React mounts twice', async () => {
    setPath('/auth/confirm?token_hash=once&type=email');
    await render(<StrictMode><AuthConfirmPage /></StrictMode>);
    expect(client.auth.verifyOtp).not.toHaveBeenCalled();
    await click('Sign in');
    expect(client.auth.verifyOtp).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/');
  });

  it('the address bar no longer shows the token', async () => {
    await open('token_hash=secret-ish&type=invite');
    expect(window.location.search).toBe('');
  });
});

describe('set-password page', () => {
  beforeEach(() => setPath('/set-password'));

  it('without a session, points to a new link', async () => {
    await render(<SetPasswordPage />);
    expect(container.textContent).toMatch(/may have expired/);
    expect(container.querySelector('input[type="password"]')).toBeNull();
  });

  it('checks length and match before calling Supabase, then saves and goes home', async () => {
    await signedIn();
    await render(<SetPasswordPage />);
    expect(input('New password').getAttribute('autocomplete')).toBe('new-password');

    await type('New password', 'short');
    await type('Confirm new password', 'short');
    await click('Save password');
    expect(alertText()).toMatch(/at least 10 characters/);

    await type('New password', 'long enough one');
    await type('Confirm new password', 'long enough two');
    await click('Save password');
    expect(alertText()).toMatch(/don't match/);
    expect(client.auth.updateUser).not.toHaveBeenCalled();

    await type('Confirm new password', 'long enough one');
    await click('Save password');
    expect(client.auth.updateUser).toHaveBeenCalledWith({ password: 'long enough one' });
    expect(window.location.pathname).toBe('/');
  });

  it('shows a weak-password rejection', async () => {
    client.auth.updateUser.mockResolvedValue(fail('weak_password'));
    await signedIn();
    await render(<SetPasswordPage />);
    await type('New password', 'password1234');
    await type('Confirm new password', 'password1234');
    await click('Save password');
    expect(alertText()).toMatch(/stronger password/);
    expect(window.location.pathname).toBe('/set-password');
  });

  it('asks for the emailed code when Supabase wants reauthentication', async () => {
    client.auth.updateUser.mockResolvedValueOnce(fail('reauthentication_needed'));
    await signedIn();
    await render(<SetPasswordPage />);
    await type('New password', 'long enough one');
    await type('Confirm new password', 'long enough one');
    await click('Save password');
    expect(client.auth.reauthenticate).toHaveBeenCalledTimes(1);
    await type('Confirmation code', '654321');
    await click('Save password');
    expect(client.auth.updateUser).toHaveBeenLastCalledWith({ password: 'long enough one', nonce: '654321' });
    expect(window.location.pathname).toBe('/');
  });

  it('a TOTP user at aal1 enters the code first', async () => {
    withTotp(client);
    await signedIn();
    await render(<SetPasswordPage />);
    expect(container.querySelector('input[type="password"]')).toBeNull();
    client.auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue(ok({ currentLevel: 'aal2', nextLevel: 'aal2' }));
    await type('Authentication code', '123456');
    await click('Continue');
    expect(input('New password')).toBeTruthy();
  });
});

describe('profile page', () => {
  beforeEach(() => setPath('/profile'));

  it('not signed in: goes to sign-in', async () => {
    await render(<ProfilePage />);
    expect(window.location.pathname).toBe('/sign-in');
  });

  it('shows the email and signs out', async () => {
    await signedIn();
    await render(<ProfilePage />);
    expect(container.textContent).toContain(EMAIL);
    const go = vi.spyOn(afterSignOut, 'go').mockImplementation(() => {});
    await click('Sign out');
    expect(client.auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(go).toHaveBeenCalled();
    go.mockRestore();
  });

  it('signs out everywhere: every session of the account ends', async () => {
    await signedIn();
    await render(<ProfilePage />);
    expect(container.textContent).toMatch(/also signs out your other devices and browsers/);
    const go = vi.spyOn(afterSignOut, 'go').mockImplementation(() => {});
    await click('Sign out everywhere');
    expect(client.auth.signOut).toHaveBeenCalledWith({ scope: 'global' });
    expect(client.auth.signOut).not.toHaveBeenCalledWith({ scope: 'local' });
    expect(go).toHaveBeenCalled();
    go.mockRestore();
  });

  it('has a visible way back to the app', async () => {
    await signedIn();
    await render(<ProfilePage />);
    const back = [...container.querySelectorAll('a')].find(l => l.textContent?.trim() === 'Back to Drift')!;
    await act(async () => { back.click(); });
    expect(window.location.pathname).toBe('/');
  });

  it('enrolls an authenticator app: QR code, secret, then a code', async () => {
    await signedIn();
    await render(<ProfilePage />);
    await click('Add an authenticator app');
    expect(client.auth.mfa.enroll).toHaveBeenCalledWith({ factorType: 'totp', issuer: '[staging] Drift' });
    expect(container.textContent).toContain('JBSWY3DPEHPK3PXP');
    const qr = container.querySelector('[role="img"] svg');
    expect(qr?.querySelector('rect')?.getAttribute('fill')).toBe('black');
    expect(qr?.getAttribute('viewBox')).toBe('0 0 21 21');
    expect(container.querySelector('script')).toBeNull();
    expect(qr?.querySelector('rect')?.getAttribute('onclick')).toBeNull();

    await type('Code from the app', '123456');
    await click('Turn on');
    expect(client.auth.mfa.challengeAndVerify).toHaveBeenCalledWith({ factorId: 'factor-new', code: '123456' });
    expect(statusText()).toMatch(/Authenticator app added/);
  });

  it('lists and removes a verified factor', async () => {
    const factor = { id: 'factor-1', factor_type: 'totp', status: 'verified', created_at: '2026-11-01T00:00:00Z' };
    client.auth.mfa.listFactors.mockResolvedValue(ok({ all: [factor], totp: [factor] }));
    client.auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue(ok({ currentLevel: 'aal2', nextLevel: 'aal2' }));
    await signedIn();
    await render(<ProfilePage />);
    expect(container.textContent).toContain('Authenticator app');
    await click('Remove');
    const dialog = document.querySelector('[role="alertdialog"]')!;
    await act(async () => { [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Remove')!.click(); });
    await flush();
    expect(client.auth.mfa.unenroll).toHaveBeenCalledWith({ factorId: 'factor-1' });
    expect(client.auth.refreshSession).toHaveBeenCalled();
  });

  it('a TOTP user at aal1 enters the code before seeing Profile', async () => {
    withTotp(client);
    await signedIn();
    await render(<ProfilePage />);
    expect(container.textContent).not.toContain('Sign out');
    expect(input('Authentication code')).toBeTruthy();
  });
});
