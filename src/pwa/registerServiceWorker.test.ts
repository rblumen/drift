import { describe, expect, it } from 'vitest';
import { registerServiceWorker } from './registerServiceWorker';

function setup(withSw = true) {
  const registered: [string, unknown][] = [];
  let onLoad: (() => void) | undefined;
  const nav = withSw
    ? { serviceWorker: { register: async (url: string, opts?: unknown) => { registered.push([url, opts]); } } }
    : {};
  const win = { addEventListener: (type: string, fn: () => void) => { if (type === 'load') onLoad = fn; } };
  return { nav, win: win as unknown as Pick<Window, 'addEventListener'>, registered, load: () => onLoad?.() };
}

describe('registerServiceWorker', () => {
  it('registers /sw.js at the root scope after load, in production', () => {
    const s = setup();
    registerServiceWorker(s.nav, s.win, true);
    expect(s.registered).toEqual([]);
    s.load();
    expect(s.registered).toEqual([['/sw.js', { scope: '/' }]]);
  });

  it('does nothing in dev builds or without service worker support', () => {
    const dev = setup();
    registerServiceWorker(dev.nav, dev.win, false);
    dev.load();
    expect(dev.registered).toEqual([]);
    const none = setup(false);
    expect(() => { registerServiceWorker(none.nav, none.win, true); none.load(); }).not.toThrow();
  });
});
