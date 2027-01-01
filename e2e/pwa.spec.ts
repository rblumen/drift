// Installable app (#453, spec §5.10): manifest, icons, and an assets-only
// service worker that never caches API or user data.
import { test, expect, openWithFixture } from './fixture';

test('the manifest is linked and its icons load', async ({ page, offsite }) => {
  void offsite;
  await page.goto('/');
  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  expect(href).toBe('/manifest.webmanifest');
  const manifest = await (await page.request.get(href!)).json() as {
    name: string; short_name: string; start_url: string; display: string;
    icons: { src: string; sizes: string; type: string; purpose: string }[];
  };
  expect(manifest).toMatchObject({ short_name: 'Drift', start_url: '/', display: 'standalone' });
  const sizes = manifest.icons.filter(i => i.type === 'image/png').map(i => `${i.sizes} ${i.purpose}`);
  expect(sizes).toEqual(expect.arrayContaining(['192x192 any', '512x512 any', '512x512 maskable']));
  const apple = await page.locator('link[rel="apple-touch-icon"]').getAttribute('href');
  for (const src of [...manifest.icons.map(i => i.src), apple!]) {
    const r = await page.request.get(src);
    expect(r.status(), src).toBe(200);
  }
});

test.describe('service worker', () => {
  test.use({ serviceWorkers: 'allow' });

  test('opens offline after one visit, and caches only static files', async ({ page, context, offsite }) => {
    void offsite;
    await openWithFixture(page);
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    // The first visit precached the shell; reload once so the page is controlled.
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

    await context.setOffline(true);
    await page.reload();
    // Guest data comes from localStorage, the app shell from the cache.
    await expect(page.getByText('Schwab Joint Taxable, Fidelity Trad IRA').first()).toBeVisible();
    await context.setOffline(false);

    const cached = await page.evaluate(async () => {
      const urls: string[] = [];
      for (const name of await caches.keys()) {
        for (const r of await (await caches.open(name)).keys()) urls.push(new URL(r.url).pathname);
      }
      return urls;
    });
    expect(cached).toContain('/index.html');
    for (const path of cached) {
      expect(path, 'cached path').toMatch(/^\/(index\.html|assets\/[^/]+|[\w-]+\.(svg|png|webmanifest))$/);
    }
  });
});
