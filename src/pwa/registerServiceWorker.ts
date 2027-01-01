// Registers the assets-only service worker (public/sw.js, spec §5.10) so the
// app can be installed and opens offline. Production builds only: in dev it
// would serve stale modules. Registering fetches /sw.js and nothing else; the
// worker itself never sees API, Supabase, or localStorage data.

type Nav = { serviceWorker?: { register(url: string, opts?: { scope?: string }): Promise<unknown> } };

export function registerServiceWorker(
  nav: Nav = navigator as unknown as Nav,
  win: Pick<Window, 'addEventListener'> = window,
  prod: boolean = import.meta.env.PROD,
): void {
  if (!prod || !nav.serviceWorker) return;
  const sw = nav.serviceWorker;
  // After load, so it doesn't compete with the first paint.
  win.addEventListener('load', () => {
    sw.register('/sw.js', { scope: '/' }).catch(() => { /* not installable here; the app works the same */ });
  });
}
