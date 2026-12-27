// @vitest-environment jsdom
// The terms acceptance gate (spec §5.11, #460).
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { mount } from '../../testkit/render';
import { TermsGate, termsGateDeps } from './TermsGate';
import { LegalLinks } from './LegalLinks';

const original = { ...termsGateDeps };
afterEach(() => Object.assign(termsGateDeps, original));

function fakeClient(stored: string | null, opts: { readError?: boolean; updateError?: boolean } = {}) {
  const update = vi.fn(() => ({ eq: async () => ({ error: opts.updateError ? { code: 'x' } : null }) }));
  const client = {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => (opts.readError
        ? { data: null, error: { code: 'PGRST' } }
        : { data: { terms_version: stored }, error: null }) }) }),
      update,
    }),
  } as unknown as SupabaseClient;
  return { client, update };
}

function setup(stored: string | null, opts: { draft?: boolean; readError?: boolean; updateError?: boolean } = {}) {
  const fake = fakeClient(stored, opts);
  const client = vi.fn(async () => fake.client);
  Object.assign(termsGateDeps, { client, draft: () => opts.draft ?? false, version: () => 't:2|p:2', signOut: vi.fn() });
  return { ...fake, clientFn: client };
}

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

describe('TermsGate', () => {
  it('is off while the documents are drafts, and asks the server nothing', async () => {
    const { clientFn } = setup(null, { draft: true });
    const el = await mount(<TermsGate userId="u1" />);
    await flush();
    expect(clientFn).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
    expect(el.textContent).toBe('');
  });

  it('is off for guests', async () => {
    const { clientFn } = setup(null);
    await mount(<TermsGate userId={null} />);
    await flush();
    expect(clientFn).not.toHaveBeenCalled();
  });

  it('first sign-in: accepting records the version', async () => {
    const { update } = setup(null);
    await mount(<TermsGate userId="u1" />);
    await flush();
    const dialog = document.body.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain('Before you continue');
    expect(dialog.querySelector('a[href="/terms"]')).not.toBeNull();
    expect(dialog.querySelector('a[href="/privacy"]')).not.toBeNull();
    const accept = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Accept and continue')!;
    expect(accept.disabled).toBe(true);
    await act(async () => { dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    expect(accept.disabled).toBe(false);
    await act(async () => { accept.click(); });
    await flush();
    expect(update).toHaveBeenCalledWith({ terms_version: 't:2|p:2' });
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('a changed version asks again; the current one does not', async () => {
    setup('t:1|p:2');
    await mount(<TermsGate userId="u1" />);
    await flush();
    expect(document.body.querySelector('[role="alertdialog"]')!.textContent).toContain("Drift's terms have changed");
  });

  it('already accepted: nothing shown', async () => {
    setup('t:2|p:2');
    await mount(<TermsGate userId="u1" />);
    await flush();
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('fails closed when the profile cannot be read, and offers sign out', async () => {
    setup(null, { readError: true });
    await mount(<TermsGate userId="u1" />);
    await flush();
    const dialog = document.body.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain("Couldn't check");
    await act(async () => { [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Sign out')!.click(); });
    expect(termsGateDeps.signOut).toHaveBeenCalled();
  });

  it('keeps the dialog open when saving fails', async () => {
    setup(null, { updateError: true });
    await mount(<TermsGate userId="u1" />);
    await flush();
    const dialog = document.body.querySelector('[role="alertdialog"]')!;
    await act(async () => { dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    await act(async () => { [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Accept and continue')!.click(); });
    await flush();
    expect(document.body.querySelector('[role="alert"]')!.textContent).toContain("Couldn't save");
  });
});

describe('LegalLinks', () => {
  it('links both documents and, while drafts, says they are not in effect', async () => {
    const el = await mount(<LegalLinks agree />);
    expect(el.querySelector('a[href="/terms"]')).not.toBeNull();
    expect(el.querySelector('a[href="/privacy"]')).not.toBeNull();
    expect(el.textContent).toContain('drafts, not yet in effect');
    expect(el.textContent).not.toContain('you agree');
  });
});
