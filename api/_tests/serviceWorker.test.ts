// Runs the shipped service worker (public/sw.js) against a stand-in for the
// worker globals and pins spec §5.10: it caches only static assets, never API
// or Supabase responses, so portfolio data stays out of the cache.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const SOURCE = readFileSync(join(ROOT, 'public', 'sw.js'), 'utf8');
const ORIGIN = 'https://drift.example.test';

type Res = { ok: boolean; status: number; type: string; body: string; clone(): Res };
const res = (body: string, status = 200, type = 'basic'): Res =>
  ({ ok: status >= 200 && status < 300, status, type, body, clone() { return res(body, status, type); } });

type Req = { url: string; method: string; mode: string };
const req = (path: string, init: Partial<Req> = {}): Req =>
  ({ url: path.startsWith('http') ? path : ORIGIN + path, method: 'GET', mode: 'cors', ...init });

const keyOf = (r: Req | string) => (typeof r === 'string' ? new URL(r, ORIGIN).href : r.url);

function makeWorker(network: (r: Req) => Promise<Res>) {
  const store = new Map<string, Map<string, Res>>();
  const listeners: Record<string, (e: unknown) => void> = {};
  const fetched: string[] = [];
  const cache = (name: string) => {
    if (!store.has(name)) store.set(name, new Map());
    const m = store.get(name)!;
    return {
      match: async (r: Req | string) => m.get(keyOf(r)),
      put: async (r: Req | string, v: Res) => { m.set(keyOf(r), v); },
      addAll: async (paths: string[]) => { for (const p of paths) m.set(keyOf(p), res(`precache ${p}`)); },
      keys: async () => [...m.keys()].map(url => ({ url })),
      delete: async (r: { url: string }) => m.delete(r.url),
    };
  };
  const self = {
    location: new URL(ORIGIN + '/sw.js'),
    addEventListener: (type: string, fn: (e: unknown) => void) => { listeners[type] = fn; },
    skipWaiting: () => {},
    clients: { claim: async () => {} },
  };
  runInNewContext(SOURCE, {
    self,
    URL,
    Promise,
    caches: {
      open: async (name: string) => cache(name),
      keys: async () => [...store.keys()],
      delete: async (name: string) => store.delete(name),
    },
    fetch: (r: Req) => { fetched.push(r.url); return network(r); },
  });

  /** Dispatches a fetch event: the response the worker gave, or 'untouched'. */
  async function dispatch(r: Req): Promise<Res | 'untouched'> {
    let answer: Promise<Res> | undefined;
    listeners.fetch({ request: r, respondWith: (p: Promise<Res>) => { answer = p; } });
    return answer ? await answer : 'untouched';
  }
  async function lifecycle(type: 'install' | 'activate') {
    let wait: Promise<unknown> = Promise.resolve();
    listeners[type]({ waitUntil: (p: Promise<unknown>) => { wait = p; } });
    await wait;
  }
  const cached = () => [...store.values()].flatMap(m => [...m.keys()]).map(u => u.replace(ORIGIN, ''));
  return { dispatch, lifecycle, cached, store, fetched };
}

let online = true;
const network = async (r: Req) => {
  if (!online) throw new TypeError('offline');
  return res(`net ${r.url}`);
};

describe('service worker (spec §5.10)', () => {
  beforeEach(() => { online = true; });

  it('install precaches only the shell and static files', async () => {
    const w = makeWorker(network);
    await w.lifecycle('install');
    expect(w.cached().sort()).toEqual([
      '/apple-touch-icon.png', '/favicon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png',
      '/index.html', '/logo-mark.svg', '/logo-wordmark.svg', '/manifest.webmanifest',
    ]);
  });

  it.each([
    ['an API GET', req('/api/v1/portfolio')],
    ['the bare /api path', req('/api')],
    ['an API page load', req('/api/v1/health', { mode: 'navigate' })],
    ['an API POST', req('/api/v1/sync', { method: 'POST' })],
    ['a Supabase REST call', req('https://abcd.supabase.co/rest/v1/portfolios?select=*')],
    ['a Supabase auth call', req('https://abcd.supabase.co/auth/v1/token')],
    ['another origin', req('https://example.org/assets/x.js')],
    ['a non-GET asset', req('/assets/index-abc.js', { method: 'PUT' })],
    ['an unlisted same-origin file', req('/private.json')],
    ['an asset with a query', req('/assets/index-abc.js?user=1')],
  ])('never handles or caches %s', async (_label, r) => {
    const w = makeWorker(network);
    expect(await w.dispatch(r)).toBe('untouched');
    expect(w.cached()).toEqual([]);
    expect(w.fetched).toEqual([]);
  });

  it('serves hashed assets cache-first', async () => {
    const w = makeWorker(network);
    const first = await w.dispatch(req('/assets/index-abc.js'));
    expect(first).not.toBe('untouched');
    expect(w.cached()).toEqual(['/assets/index-abc.js']);
    online = false;
    const again = await w.dispatch(req('/assets/index-abc.js'));
    expect((again as Res).body).toBe(`net ${ORIGIN}/assets/index-abc.js`);
  });

  it('does not cache failed or opaque answers', async () => {
    const w = makeWorker(async r => (r.url.endsWith('a.js') ? res('err', 500) : res('x', 200, 'opaque')));
    await w.dispatch(req('/assets/a.js'));
    await w.dispatch(req('/assets/b.js'));
    expect(w.cached()).toEqual([]);
  });

  it('keeps only the newest 60 hashed assets', async () => {
    const w = makeWorker(network);
    await w.lifecycle('install');
    for (let i = 0; i < 65; i++) await w.dispatch(req(`/assets/chunk-${i}.js`));
    const assets = w.cached().filter(p => p.startsWith('/assets/'));
    expect(assets).toHaveLength(60);
    expect(assets[0]).toBe('/assets/chunk-5.js');
    expect(w.cached()).toContain('/index.html'); // the shell is never pruned
  });

  it('page loads go to the network first and fall back to the cached shell offline', async () => {
    const w = makeWorker(network);
    await w.lifecycle('install');
    const live = await w.dispatch(req('/settings?x=1', { mode: 'navigate' }));
    expect((live as Res).body).toBe(`net ${ORIGIN}/settings?x=1`);
    // Stored once, under /index.html, never under the page's own URL.
    expect(w.cached()).not.toContain('/settings?x=1');
    online = false;
    const offline = await w.dispatch(req('/', { mode: 'navigate' }));
    expect((offline as Res).body).toBe(`net ${ORIGIN}/settings?x=1`);
  });

  it('activate deletes older caches', async () => {
    const w = makeWorker(network);
    w.store.set('drift-static-v0', new Map([[`${ORIGIN}/assets/old.js`, res('old')]]));
    await w.lifecycle('install');
    await w.lifecycle('activate');
    expect([...w.store.keys()]).toEqual(['drift-static-v1']);
  });
});
