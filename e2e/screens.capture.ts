// Phone screenshots of every screen, for PR before/after comparisons (#454).
// Synthetic fixture only. Run on request:
//   CAPTURE_SCREENS=1 SCREENS_DIR=<folder> npx playwright test --project=iphone
import { test, openWithFixture, openTab, TABS } from './fixture';

const dir = process.env.SCREENS_DIR ?? 'test-results/screens';

test('capture every screen', async ({ page }, info) => {
  await openWithFixture(page);
  for (const tab of TABS) {
    await openTab(page, tab);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: `${dir}/${info.project.name}-${tab.toLowerCase()}.png`, fullPage: true });
  }
});
