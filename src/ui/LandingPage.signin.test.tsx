// The landing switch (#272): VITE_SHOW_SIGN_IN is off during the alpha, and the
// landing renders as before. On, it offers "Continue as guest" and Sign in.

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LandingPage, SHOW_SIGN_IN_DEFAULT } from './LandingPage';

const GUEST_LABEL = 'Continue as guest — no signup, your data stays in this browser';

describe('LandingPage sign-in switch', () => {
  it('is off by default in this build', () => {
    expect(SHOW_SIGN_IN_DEFAULT).toBe(false);
  });

  it('off: no Sign in link and the entry button reads as before', () => {
    const html = renderToStaticMarkup(<LandingPage onEnter={() => {}} />);
    expect(html).not.toContain('/sign-in');
    expect(html).not.toContain('Sign in');
    expect(html).not.toContain(GUEST_LABEL);
    expect(html).toContain('Enter the app →');
  });

  it('on: Sign in link to /sign-in and the guest wording', () => {
    const html = renderToStaticMarkup(<LandingPage onEnter={() => {}} showSignIn />);
    expect(html).toContain('href="/sign-in"');
    expect(html).toContain('Sign in');
    expect(html).toContain(GUEST_LABEL);
    expect(html).not.toContain('Enter the app →');
  });
});
