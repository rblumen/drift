// Phone-viewport smoke tests of the key guest flows (spec §5.10, #454).
import { test, expect, openWithFixture, openTab, expectNoSidewaysScroll, expectTapTarget, TABS } from './fixture';

test.beforeEach(async ({ page, offsite }) => {
  void offsite; // arms the localhost-only check for every test
  await openWithFixture(page);
});

for (const tab of TABS) {
  test(`${tab} fits the phone width`, async ({ page }) => {
    await openTab(page, tab);
    await expectNoSidewaysScroll(page);
  });
}

test('the workflow tabs are tall enough to tap', async ({ page }) => {
  const tabs = page.getByRole('tablist', { name: 'Workflow sections' }).getByRole('tab');
  for (const tab of await tabs.all()) {
    expect((await tab.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
});

test('the header actions have 44 px touch targets', async ({ page }) => {
  for (const name of ['Save portfolio as JSON', 'Load portfolio from JSON', 'Clear all data', 'How it works']) {
    await expectTapTarget(page, page.getByRole('button', { name, exact: true }));
  }
  await expectTapTarget(page, page.getByRole('button', { name: 'Dismiss beta banner' }));
});

test('account and position actions have 44 px touch targets', async ({ page }) => {
  await openTab(page, 'Accounts');
  for (const name of ['Hide details for Fidelity HSA', 'Lock account (exclude from trades)', 'Edit Fidelity HSA', 'Remove Fidelity HSA', 'Remove ZQXT']) {
    await expectTapTarget(page, page.getByRole('button', { name }).last());
  }
  await expectTapTarget(page, page.getByRole('button', { name: 'Lock position (exclude from trades)' }).last());
  await expectTapTarget(page, page.getByRole('button', { name: 'Closed', exact: true }).last());
});

test('a holdings table fits the screen: lock and remove need no sideways scroll', async ({ page }) => {
  await openTab(page, 'Accounts');
  const table = page.locator('table', { hasText: 'ZQXT' });
  const { scrollWidth, clientWidth } = await table.evaluate(t => ({
    scrollWidth: t.parentElement!.scrollWidth, clientWidth: t.parentElement!.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});

test('Results: every account\'s trade table fits the screen', async ({ page }) => {
  await openTab(page, 'Results');
  const tables = page.locator('table', { has: page.getByRole('columnheader', { name: 'Action' }) });
  expect(await tables.count()).toBeGreaterThan(0);
  for (const table of await tables.all()) {
    const { scrollWidth, clientWidth } = await table.evaluate(t => ({
      scrollWidth: t.parentElement!.scrollWidth, clientWidth: t.parentElement!.clientWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  }
});

test('Results: the allocation chart\'s view buttons and flags are easy to tap', async ({ page }) => {
  await openTab(page, 'Results');
  await expectTapTarget(page, page.getByRole('button', { name: 'See reasoning' }).first());
  await expectTapTarget(page, page.getByRole('button', { name: 'Bar view' }));
});

for (const tab of ['Strategy', 'Classify'] as const) {
  test(`${tab}: every table fits the screen`, async ({ page }) => {
    await openTab(page, tab);
    const wide = await page.locator('main table').evaluateAll(tables => tables
      .map(t => t.parentElement!)
      .filter(p => p.scrollWidth > p.clientWidth)
      .map(p => `${(p.textContent ?? '').slice(0, 40)}: ${p.scrollWidth} > ${p.clientWidth}`));
    expect(wide).toEqual([]);
  });
}

test('Strategy: placement choices and switches are easy to tap', async ({ page }) => {
  await openTab(page, 'Strategy');
  await expectTapTarget(page, page.getByRole('combobox', { name: 'Cash — 1st placement choice' }));
  await expectTapTarget(page, page.getByRole('spinbutton', { name: 'Cash target weight (%)' }));
  await expectTapTarget(page, page.getByRole('button', { name: 'Normalize to 100%' }));
});

test('Classify: the class pickers are easy to tap', async ({ page }) => {
  await openTab(page, 'Classify');
  await expectTapTarget(page, page.getByRole('combobox', { name: 'Assign asset class to ZQXT' }));
  await expectTapTarget(page, page.getByRole('combobox', { name: 'Asset class for VOO' }));
  await expectTapTarget(page, page.getByRole('button', { name: 'Edit decomposition for FZILX' }));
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
