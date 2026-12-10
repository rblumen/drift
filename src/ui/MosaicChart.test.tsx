// @vitest-environment jsdom
//
// Mosaic chart of holdings by account and asset-class family (issue #277).
import { describe, it, expect } from 'vitest';
import { useState } from 'react';
import { act } from 'react';
import { MosaicChart, buildMosaicRows } from './MosaicChart';
import { AllocationViews, ChartToggle } from './AllocationViews';
import type { ChartView } from './AllocationViews';
import { mount, container } from '../testkit/render';

const ACCOUNTS = [
  { id: 'roth', name: 'Roth IRA', type: 'ROTH_IRA' as const },
  { id: 'hsa', name: 'HSA', type: 'HSA' as const },
  { id: 'k401', name: '401(k)', type: 'FOUR_OH_ONE_K' as const },
  { id: 'tax', name: 'Brokerage', type: 'TAXABLE' as const },
  { id: 'ira', name: 'Small IRA', type: 'TRADITIONAL_IRA' as const },
  { id: 'empty', name: 'Empty', type: 'TAXABLE' as const },
];
const BEFORE = {
  roth: { US_LARGE_CAP: 30_000, FIXED_INCOME: 10_000 },
  hsa: { US_TOTAL_MARKET: 5_000 },
  k401: { US_LARGE_CAP: 40_000, US_MID_CAP: 20_000, DEVELOPED_INTL: 30_000, EMERGING_INTL: 10_000 },
  tax: { US_LARGE_CAP: 45_000, MUNI_BOND: 5_000 },
  ira: { CRYPTO: 5_000 },
  empty: {},
};
const AFTER = {
  roth: { US_LARGE_CAP: 40_000 },
  hsa: { US_TOTAL_MARKET: 5_000 },
  k401: { US_LARGE_CAP: 60_000, DEVELOPED_INTL: 30_000, EMERGING_INTL: 10_000 },
  tax: { US_LARGE_CAP: 15_000, MUNI_BOND: 35_000, CASH: -0.004 },
  ira: { CRYPTO: 5_000 },
  empty: {},
};
const rows = () => buildMosaicRows(ACCOUNTS, BEFORE, AFTER);

describe('buildMosaicRows (#277)', () => {
  it('groups accounts by tax treatment, largest first within a group, and drops empty accounts', () => {
    expect(rows().map(r => `${r.group}:${r.id}`)).toEqual([
      'TAXABLE:tax', 'TAX_DEFERRED:k401', 'TAX_DEFERRED:ira', 'TAX_FREE:roth', 'TAX_FREE:hsa',
    ]);
  });

  it('rolls classes up to families and never reports a negative cell', () => {
    const k401 = rows().find(r => r.id === 'k401')!;
    expect(k401.before).toEqual({ US: 60_000, INTL: 30_000, EM: 10_000, BONDS: 0, ALTS: 0, CASH: 0 });
    const tax = rows().find(r => r.id === 'tax')!;
    expect(tax.after).toEqual({ US: 15_000, INTL: 0, EM: 0, BONDS: 35_000, ALTS: 0, CASH: 0 });
  });
});

describe('MosaicChart (#277)', () => {
  const cells = (side: string, id: string) =>
    [...container.querySelectorAll<HTMLElement>(`[data-testid="mosaic-${side}-${id}"] [data-family]`)];

  it('sizes each segment by its share of the account, before and after', async () => {
    await mount(<MosaicChart rows={rows()} />);
    expect(cells('before', 'tax').map(c => `${c.dataset.family}:${c.style.width}`)).toEqual(['US:90%', 'BONDS:10%']);
    expect(cells('after', 'tax').map(c => `${c.dataset.family}:${c.style.width}`)).toEqual(['US:30%', 'BONDS:70%']);
  });

  it('gives a bigger account a taller row and keeps a small one visible', async () => {
    await mount(<MosaicChart rows={rows()} />);
    const h = (id: string) => parseFloat((container.querySelector(`[data-testid="mosaic-before-${id}"]`)!.closest('.grid') as HTMLElement).style.height);
    expect(h('k401')).toBeGreaterThan(h('tax'));
    expect(h('tax')).toBeGreaterThan(h('roth'));
    // 5,000 of 200,000 would be about 6px; the row is held at the minimum.
    expect(h('hsa')).toBe(16);
  });

  it('says in each tooltip the account, class, dollars and both shares', async () => {
    await mount(<MosaicChart rows={rows()} />);
    const tip = cells('after', 'tax').find(c => c.dataset.family === 'BONDS')!.title;
    expect(tip).toBe('Brokerage · Bonds after trades: $35,000 · 70.0% of the account · 17.5% of the household');
  });

  it('carries the same numbers in a table for screen readers', async () => {
    await mount(<MosaicChart rows={rows()} />);
    const table = container.querySelector('table')!;
    expect(table.querySelector('caption')!.textContent).toContain('now and after the recommended trades');
    const row = [...table.querySelectorAll('tbody tr')].find(tr => tr.textContent!.startsWith('Brokerage'))!;
    expect([...row.querySelectorAll('td')].map(td => td.textContent)).toContain('$35,000');
    expect(row.textContent).toContain('Taxable');
  });

  it('shows the tax-treatment headings once each, in order', async () => {
    await mount(<MosaicChart rows={rows()} />);
    const heads = [...container.querySelectorAll<HTMLElement>('.uppercase')].map(e => e.title);
    expect(heads).toEqual(['Taxable', 'Tax-deferred', 'Tax-free']);
  });
});

describe('MosaicChart layout and grouping (#277)', () => {
  it('names each tax group in the left gutter, beside its accounts, not on a row of its own', async () => {
    await mount(<MosaicChart rows={rows()} />);
    const group = container.querySelector<HTMLElement>('[data-testid="mosaic-group-TAX_DEFERRED"]')!;
    expect(group.title).toBe('Tax-deferred');
    expect(group.className).toContain('absolute');
    // Its accounts are inside the same block.
    expect(group.parentElement!.querySelector('[data-testid="mosaic-before-k401"]')).not.toBeNull();
    expect(group.parentElement!.querySelector('[data-testid="mosaic-before-tax"]')).toBeNull();
  });

  it('shows the household as one bar per side, classes in the mosaic order', async () => {
    await mount(<MosaicChart rows={rows()} />);
    const bar = (side: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="mosaic-total-${side}"] [data-family]`)]
      .map(c => `${c.dataset.family}:${Math.round(parseFloat(c.style.width) * 10) / 10}%`);
    expect(bar('before')).toEqual(['US:70%', 'INTL:15%', 'EM:5%', 'BONDS:7.5%', 'ALTS:2.5%']);
    expect(bar('after')).toEqual(['US:60%', 'INTL:15%', 'EM:5%', 'BONDS:17.5%', 'ALTS:2.5%']);
  });

  it('puts the legend between the mosaic and the household bars, centred', async () => {
    await mount(<MosaicChart rows={rows()} />);
    const legend = container.querySelector<HTMLElement>('[data-testid="mosaic-legend"]')!;
    expect(legend.firstElementChild!.className).toContain('justify-center');
    const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(before(container.querySelector('[data-testid="mosaic-before-tax"]')!, legend)).toBe(true);
    expect(before(legend, container.querySelector('[data-testid="mosaic-total-before"]')!)).toBe(true);
  });

  it('centres the group name on its rule', async () => {
    await mount(<MosaicChart rows={rows()} />);
    expect(container.querySelector<HTMLElement>('[data-testid="mosaic-group-TAX_FREE"]')!.className).toContain('items-center');
  });

  it('centres the legend on the two charts, not the whole card', async () => {
    await mount(<MosaicChart rows={rows()} />);
    const cell = container.querySelector<HTMLElement>('[data-testid="mosaic-legend"]')!.parentElement!;
    expect(cell.style.gridColumn).toContain('3');
    expect(cell.style.gridColumn).toContain('span 2');
  });

  it('has no grouping toggle and no caption; the explanation is on the "?"', async () => {
    await mount(<MosaicChart rows={rows()} />);
    expect(container.querySelector('[aria-label="Group the chart by"]')).toBeNull();
    expect(container.querySelector('[data-testid^="mosaic-classes"]')).toBeNull();
    const help = [...container.querySelectorAll<HTMLElement>('[title]')].find(e => e.title.startsWith('Each row is an account'))!;
    expect(help).toBeTruthy();
    expect(help.querySelector('button')).not.toBeNull();
    // Hidden until asked for: only the title attribute carries it.
    expect(container.textContent).not.toContain('Each row is an account');
  });
});

describe('MosaicChart phone layout (#277)', () => {
  const SAME_BROKER = [
    { id: 'a', name: 'Fidelity Rollover IRA', type: 'TRADITIONAL_IRA' as const },
    { id: 'b', name: 'Fidelity Roth IRA', type: 'ROTH_IRA' as const },
    { id: 'c', name: 'Fidelity Individual Brokerage', type: 'TAXABLE' as const },
  ];
  const HOLD = { a: { US_LARGE_CAP: 50_000 }, b: { US_LARGE_CAP: 30_000 }, c: { FIXED_INCOME: 20_000 } };

  it('is a separate block shown only below the sm breakpoint, and the wide one only above it', async () => {
    await mount(<MosaicChart rows={rows()} />);
    expect(container.querySelector('[data-testid="mosaic-narrow"]')!.className).toContain('sm:hidden');
    expect(container.querySelector('[data-testid="mosaic-wide"]')!.className).toContain('hidden sm:block');
  });

  it('stacks Current above After trades', async () => {
    await mount(<MosaicChart rows={rows()} />);
    const narrow = container.querySelector('[data-testid="mosaic-narrow"]')!;
    const stacks = [...narrow.querySelectorAll('[data-testid^="mosaic-stack-before"], [data-testid^="mosaic-stack-after"]')]
      .map(e => e.getAttribute('data-testid')!.split('-')[2]);
    expect(stacks.indexOf('after')).toBeGreaterThan(stacks.lastIndexOf('before'));
  });

  it('gives each account name its own full-width line, so same-broker accounts can be told apart', async () => {
    await mount(<MosaicChart rows={buildMosaicRows(SAME_BROKER, HOLD, HOLD)} />);
    const names = [...container.querySelectorAll<HTMLElement>('[data-testid^="mosaic-stack-name-before-"]')];
    expect(names.map(n => n.textContent)).toEqual(['Fidelity Individual Brokerage', 'Fidelity Rollover IRA', 'Fidelity Roth IRA']);
    // The name line sits above the band, not beside it.
    for (const n of names) {
      const block = n.parentElement!.parentElement!;
      expect(block.children).toHaveLength(2);
      expect(block.children[1].querySelector('[data-family]')).not.toBeNull();
    }
  });

  it('sizes each side by its own balances and shows the same segments', async () => {
    await mount(<MosaicChart rows={rows()} />);
    const cells = [...container.querySelectorAll<HTMLElement>('[data-testid="mosaic-stack-after-tax"] [data-family]')];
    expect(cells.map(c => `${c.dataset.family}:${c.style.width}`)).toEqual(['US:30%', 'BONDS:70%']);
    expect(container.querySelector('[data-testid="mosaic-stack-total-after"]')).not.toBeNull();
  });
});

describe('mosaic option in the chart toggle (#277)', () => {
  function Harness() {
    const [view, setView] = useState<ChartView>('bar');
    return (
      <div>
        <ChartToggle view={view} onViewChange={setView} />
        <AllocationViews view={view} familyRows={[{ label: 'US', a: 1, b: 1 }]} subRows={[]} familyColors={['#082855']} total={200_000} mosaicRows={rows()} />
      </div>
    );
  }

  it('is the last option, radar is not offered, and it switches the pane to the mosaic', async () => {
    await mount(<Harness />);
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[role="group"] button')];
    expect(buttons.map(b => b.getAttribute('aria-label'))).toEqual(['Donut view', 'Bar view', 'By account view']);
    expect(container.querySelector('[data-testid="mosaic-before-tax"]')).toBeNull();
    await act(async () => { buttons[2].click(); });
    expect(container.querySelector('[data-testid="mosaic-before-tax"]')).not.toBeNull();
    expect(container.textContent).toContain('After trades');
  });
});
