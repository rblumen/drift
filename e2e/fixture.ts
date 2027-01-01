// Shared setup for the phone smoke tests (#454).
import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';

/** The synthetic household loaded through the app's own ↑ Load button. */
export const FIXTURE = fileURLToPath(new URL('../src/data/fixtures/phone-smoke.json', import.meta.url));

export const TABS = ['Overview', 'Accounts', 'Classify', 'Strategy', 'Results'] as const;

/** Guest mode sends nothing (CLAUDE.md): every request must stay on localhost. */
export const test = base.extend<{ offsite: string[] }>({
  offsite: async ({ page }, use) => {
    const offsite: string[] = [];
    await page.route(url => url.hostname !== 'localhost', route => {
      offsite.push(new URL(route.request().url()).hostname);
      return route.abort();
    });
    await use(offsite);
    expect(offsite, 'requests that left the browser').toEqual([]);
  },
});

export { expect };

/** Opens the app past the landing page and loads the fixture with ↑ Load. */
export async function openWithFixture(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByRole('button', { name: 'Enter the app →' }).first().click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Load portfolio from JSON' }).click();
  await (await chooser).setFiles(FIXTURE);
  await expect(page.getByText('Schwab Joint Taxable, Fidelity Trad IRA').first()).toBeVisible();
}

export async function openTab(page: Page, name: (typeof TABS)[number]): Promise<void> {
  await page.getByRole('tab', { name: new RegExp(`^(\\d\\d )?${name}`) }).click();
  await expect(page.getByRole('tab', { name: new RegExp(`^(\\d\\d )?${name}`), selected: true })).toBeVisible();
}

/** §5.10: the page itself never scrolls sideways. */
export async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth, 'page width beyond the viewport').toBeLessThanOrEqual(clientWidth);
}

/**
 * §5.10: a touch target of at least 44 px. A tap anywhere in the 44 px square
 * centred on the control reaches it, whether the control is that big or a
 * smaller icon with an invisible touch area around it (the .tap utility).
 */
export async function expectTapTarget(page: Page, locator: Locator, label = String(locator)): Promise<void> {
  await locator.scrollIntoViewIfNeeded({ timeout: 5000 });
  const box = await locator.boundingBox();
  expect(box, 'control is on screen').not.toBeNull();
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + box!.height / 2;
  const handle = await locator.elementHandle();
  const misses = await page.evaluate(([el, x, y]) => {
    const out: string[] = [];
    for (const [dx, dy] of [[-21, -21], [21, -21], [-21, 21], [21, 21], [0, -21], [0, 21], [-21, 0], [21, 0]]) {
      const hit = document.elementFromPoint(x + dx, y + dy);
      if (!hit || !(el as Element).contains(hit)) out.push(`${dx},${dy}`);
    }
    return out;
  }, [handle, cx, cy] as const);
  expect(misses, `taps that miss ${label}`).toEqual([]);
}
