// Drift service worker: static assets only (spec §5.10).
//
// It caches the app shell so the installed app opens offline, and nothing
// else. It never caches, or even intercepts, API calls (/api/), Supabase, or
// any other origin, so portfolio data never enters the cache. Guest mode keeps
// its data in localStorage, which a service worker can't read.
//
//   - /assets/* (Vite's content-hashed bundles and fonts) and the files listed
//     in STATIC: cache first, so they load without the network.
//   - Page loads (navigations): network first, so a new deploy shows at once;
//     the cached index.html is the offline fallback. index.html is the same
//     static file for everyone and holds no user data.
//   - Everything else: left to the browser, untouched.
//
// api/_tests/serviceWorker.test.ts runs this file and pins those rules.

const CACHE = 'drift-static-v1';
const SHELL = '/index.html';
// Every deploy brings new hashed bundles; keep only the newest this many.
const MAX_ASSETS = 60;
const STATIC = [
  '/favicon.svg',
  '/logo-mark.svg',
  '/logo-wordmark.svg',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
];

/** What this worker does with a request: 'asset', 'page', or null (not handled). */
function route(request) {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return null;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return null;
  if (request.mode === 'navigate') return 'page';
  if (url.search) return null;
  if (url.pathname.startsWith('/assets/') || STATIC.includes(url.pathname)) return 'asset';
  return null;
}

/** Only plain, complete, same-origin answers go in the cache. */
function cacheable(response) {
  return response.ok && response.status === 200 && response.type === 'basic';
}

async function asset(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (cacheable(response)) {
    await cache.put(request, response.clone());
    await prune(cache);
  }
  return response;
}

/** Drop the oldest /assets/ entries past MAX_ASSETS (keys come oldest first). */
async function prune(cache) {
  const assets = (await cache.keys()).filter(key => new URL(key.url).pathname.startsWith('/assets/'));
  await Promise.all(assets.slice(0, Math.max(0, assets.length - MAX_ASSETS)).map(key => cache.delete(key)));
}

async function page(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    // Every page is index.html (the SPA rewrite); keep one copy under its own name.
    if (cacheable(response)) await cache.put(SHELL, response.clone());
    return response;
  } catch (err) {
    const shell = await cache.match(SHELL);
    if (shell) return shell;
    throw err;
  }
}

self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll([SHELL, ...STATIC])));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', event => {
  const kind = route(event.request);
  if (kind === 'asset') event.respondWith(asset(event.request));
  else if (kind === 'page') event.respondWith(page(event.request));
});
