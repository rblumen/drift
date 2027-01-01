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

describe('LandingPage: guest vs signed-in mode (#461)', () => {
  it('explains both modes once sign-in is listed, and never says signed-in data stays in the browser', () => {
    const html = renderToStaticMarkup(<LandingPage onEnter={() => {}} showSignIn />);
    expect(html).toContain('data-modes');
    const modes = html.slice(html.indexOf('data-modes'));
    const signedIn = modes.slice(modes.indexOf('Signed in'));
    expect(signedIn.replace(/\s+/g, ' ')).toContain('on its servers');
    expect(signedIn).toMatch(/Drift stores your portfolio/);
    expect(signedIn).toMatch(/each read is logged/);
    expect(signedIn).toContain('href="/privacy"');
    expect(signedIn.slice(0, signedIn.indexOf('</div>'))).not.toMatch(/stays? in (this|your) browser|never leaves/);
  });

  it('is absent while sign-in is unlisted (the alpha)', () => {
    expect(renderToStaticMarkup(<LandingPage onEnter={() => {}} />)).not.toContain('data-modes');
  });
});
