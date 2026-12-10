// @vitest-environment jsdom
//
// The placement editor shows and edits every choice the engine uses (#409).
import { describe, it, expect } from 'vitest';
import { act, useState } from 'react';
import { PlacementRulesCard, editPlacementList } from './PlacementRulesCard';
import { DEFAULT_STRATEGY } from '../../engine/strategy';
import type { Strategy } from '../../engine/types';
import { mount, container } from '../../testkit/render';

describe('editPlacementList (#409)', () => {
  it('moves a bucket to the edited choice instead of naming it twice', () => {
    expect(editPlacementList(['TAX_FREE', 'TAX_DEFERRED', 'TAXABLE'], 0, 'TAXABLE'))
      .toEqual(['TAXABLE', 'TAX_DEFERRED']);
    expect(editPlacementList(['TAX_FREE', 'TAX_DEFERRED', 'TAXABLE'], 2, 'TAX_FREE'))
      .toEqual(['TAX_DEFERRED', 'TAX_FREE']);
  });

  it('keeps the other choices when one is changed', () => {
    expect(editPlacementList(['TAX_FREE', 'TAX_DEFERRED', 'TAXABLE'], 1, 'TAX_ADVANTAGED'))
      .toEqual(['TAX_FREE', 'TAX_ADVANTAGED', 'TAXABLE']);
  });

  it('"none" removes that choice and every later one', () => {
    expect(editPlacementList(['TAX_FREE', 'TAX_DEFERRED', 'TAXABLE'], 1, '')).toEqual(['TAX_FREE']);
    expect(editPlacementList(['TAX_FREE', 'TAX_DEFERRED', 'TAXABLE'], 2, '')).toEqual(['TAX_FREE', 'TAX_DEFERRED']);
  });

  it('adds a choice at the end, and cleans up a list that already had a duplicate', () => {
    expect(editPlacementList(['TAX_FREE'], 1, 'TAXABLE')).toEqual(['TAX_FREE', 'TAXABLE']);
    expect(editPlacementList(['TAXABLE', 'TAX_DEFERRED', 'TAXABLE'], 1, 'TAX_FREE')).toEqual(['TAXABLE', 'TAX_FREE']);
  });
});

let latest: Strategy = DEFAULT_STRATEGY;
function Harness({ initial = DEFAULT_STRATEGY }: { initial?: Strategy }) {
  const [strategy, setStrategy] = useState<Strategy>(initial);
  latest = strategy;
  return <PlacementRulesCard strategy={strategy} setStrategy={setStrategy} accounts={[]} heldOrTargeted={() => true} />;
}
const select = (label: string) => container!.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
const choose = (el: HTMLSelectElement | null, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
  el!.dispatchEvent(new Event('change', { bubbles: true }));
});
const THREE_DEEP: Strategy = {
  ...DEFAULT_STRATEGY,
  placement: { ...DEFAULT_STRATEGY.placement, US_MID_CAP: ['TAX_FREE', 'TAX_DEFERRED', 'TAXABLE'] },
};

describe('placement editor offers two choices (#419)', () => {
  it('no default lists more than two choices', () => {
    for (const [ac, list] of Object.entries(DEFAULT_STRATEGY.placement)) {
      expect(list.length, ac).toBeLessThanOrEqual(2);
    }
  });

  it('shows two choices and no third', async () => {
    await mount(<Harness />);
    expect(select('US Mid Cap — 1st placement choice')?.value).toBe('TAX_FREE');
    expect(select('US Mid Cap — 2nd placement choice')?.value).toBe('TAX_DEFERRED');
    expect(container!.querySelector('select[aria-label$="3rd placement choice"]')).toBeNull();
    expect(container!.textContent).not.toContain('3rd choice');
  });

  it('offers the 2nd choice for a class that lists one', async () => {
    await mount(<Harness />);
    expect(DEFAULT_STRATEGY.placement.FIXED_INCOME).toHaveLength(1);
    expect(select('Fixed Income — 2nd placement choice')).not.toBeNull();
  });

  it('setting the 1st choice to the bucket listed 2nd leaves no duplicate', async () => {
    await mount(<Harness />);
    await choose(select('US Mid Cap — 1st placement choice'), 'TAX_DEFERRED');
    expect(latest.placement.US_MID_CAP).toEqual(['TAX_DEFERRED']);
  });
});

describe('placement editor never hides a choice a strategy carries (#409)', () => {
  it('shows a third choice when the strategy has one, and lets it be removed', async () => {
    await mount(<Harness initial={THREE_DEEP} />);
    expect(select('US Mid Cap — 3rd placement choice')?.value).toBe('TAXABLE');
    await choose(select('US Mid Cap — 3rd placement choice'), '');
    expect(latest.placement.US_MID_CAP).toEqual(['TAX_FREE', 'TAX_DEFERRED']);
  });
});
