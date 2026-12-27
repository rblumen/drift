// Phone-viewport smoke tests of the key guest flows (spec §5.10, #454).
import { test, expect, openWithFixture, openTab, expectNoSidewaysScroll, TABS } from './fixture';

test.beforeEach(async ({ page, offsite }) => {
  void offsite; // arms the localhost-only check for every test
  await openWithFixture(page);
});

// Screens that already meet §5.10's "the page never scrolls sideways". The
// rest join as #452 fixes them.
const FITS = TABS.filter(t => t !== 'Accounts');

for (const tab of FITS) {
  test(`${tab} fits the phone width`, async ({ page }) => {
    await openTab(page, tab);
    await expectNoSidewaysScroll(page);
  });
}

test.fixme('Accounts fits the phone width (#452)', async ({ page }) => {
  await openTab(page, 'Accounts');
  await expectNoSidewaysScroll(page);
});

test.fixme('the workflow tabs are tall enough to tap (#452)', async ({ page }) => {
  const tabs = page.getByRole('tablist', { name: 'Workflow sections' }).getByRole('tab');
  for (const tab of await tabs.all()) {
    expect((await tab.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
});

test('every workflow tab is reachable', async ({ page }) => {
  const tabs = page.getByRole('tablist', { name: 'Workflow sections' }).getByRole('tab');
  await expect(tabs).toHaveCount(TABS.length);
  for (const tab of TABS) await openTab(page, tab);
});

test('Results lists the trades', async ({ page }) => {
  await openTab(page, 'Results');
  await expect(page.getByText('Trade sheet')).toBeVisible();
  await expect(page.getByText(/^(buy|sell)$/i).first()).toBeVisible();
});

test('Accounts lists each account', async ({ page }) => {
  await openTab(page, 'Accounts');
  for (const name of ['Schwab Joint Taxable', 'Fidelity Trad IRA', 'Fidelity HSA']) {
    await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  }
});

test('Classify assigns a class to an unclassified ticker', async ({ page }) => {
  await openTab(page, 'Classify');
  await page.getByRole('combobox', { name: 'Assign asset class to ZQXT' }).selectOption({ label: 'Alternatives' });
  // Nothing left to tag: the Classify tab's count badge goes away.
  await expect(page.getByRole('tab', { name: /^Classify/ })).toHaveText('Classify');
});

test('Strategy edits a target weight', async ({ page }) => {
  await openTab(page, 'Strategy');
  const input = page.getByRole('spinbutton', { name: 'Cash target weight (%)' });
  await input.fill('5');
  await input.blur();
  await expect(input).toHaveValue('5');
});
