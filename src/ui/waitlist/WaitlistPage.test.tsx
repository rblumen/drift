// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WaitlistPage from './WaitlistPage';
import { mount as mountNode, container } from '../../testkit/render';

async function mount() {
  await mountNode(<WaitlistPage />);
}

function setValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

async function fill(email: string) {
  await act(async () => { setValue(container!.querySelector('#wl-email')!, email); });
}

async function submit() {
  await act(async () => {
    container!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('WaitlistPage', () => {
  it('has an unchecked news opt-in and a hidden, unfocusable honeypot', async () => {
    await mount();
    const optIn = container!.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(optIn.checked).toBe(false);
    const honeypot = container!.querySelector('#wl-website') as HTMLInputElement;
    expect(honeypot.tabIndex).toBe(-1);
    expect(honeypot.autocomplete).toBe('off');
    expect(honeypot.closest('[aria-hidden="true"]')).not.toBeNull();
  });

  it('posts to Drift\'s own API and shows the success state', async () => {
    const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await mount();
    await fill('person@example.com');
    await submit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/waitlist');
    // The server refuses anything but JSON (no cross-site form posts).
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(init.body as string)).toMatchObject({
      email: 'person@example.com', interest: 'beta', updatesOptIn: false, website: '',
    });
    expect(container!.textContent).toContain("You're on the list");
  });

  it.each([[429, 'Too many sign-ups'], [400, "doesn't look right"], [503, 'Something went wrong']])(
    'HTTP %i shows an error and keeps the form',
    async (status, text) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })));
      await mount();
      await fill('person@example.com');
      await submit();
      expect(container!.querySelector('[role="alert"]')?.textContent).toContain(text);
      expect(container!.querySelector('form')).not.toBeNull();
    },
  );

  it('a network failure shows the error state', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    await mount();
    await fill('person@example.com');
    await submit();
    expect(container!.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong');
  });
});
