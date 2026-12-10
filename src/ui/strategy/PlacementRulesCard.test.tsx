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
function Harness() {
  const [strategy, setStrategy] = useState<Strategy>(DEFAULT_STRATEGY);
  latest = strategy;
  return <PlacementRulesCard strategy={strategy} setStrategy={setStrategy} accounts={[]} heldOrTargeted={() => true} />;
}
const select = (label: string) => container!.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
const choose = (el: HTMLSelectElement | null, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
  el!.dispatchEvent(new Event('change', { bubbles: true }));
});

describe('placement editor shows every choice (#409)', () => {
  it('shows the third choice the defaults carry', async () => {
    await mount(<Harness />);
    expect(DEFAULT_STRATEGY.placement.US_MID_CAP).toEqual(['TAX_FREE', 'TAX_DEFERRED', 'TAXABLE']);
    expect(select('US Mid Cap — 3rd placement choice')?.value).toBe('TAXABLE');
  });

  it('offers a later choice only once the one before it is set', async () => {
    await mount(<Harness />);
    // Fixed income lists one bucket: a 2nd choice is offered, a 3rd is not yet.
    expect(DEFAULT_STRATEGY.placement.FIXED_INCOME).toHaveLength(1);
    expect(select('Fixed Income — 2nd placement choice')).not.toBeNull();
    expect(select('Fixed Income — 3rd placement choice')).toBeNull();
  });

  it('setting the 1st choice to a bucket listed later leaves no duplicate', async () => {
    await mount(<Harness />);
    await choose(select('US Mid Cap — 1st placement choice'), 'TAXABLE');
    expect(latest.placement.US_MID_CAP).toEqual(['TAXABLE', 'TAX_DEFERRED']);
    expect(select('US Mid Cap — 3rd placement choice')?.value).toBe('');
  });

  it('the third choice can be removed', async () => {
    await mount(<Harness />);
    await choose(select('US Mid Cap — 3rd placement choice'), '');
    expect(latest.placement.US_MID_CAP).toEqual(['TAX_FREE', 'TAX_DEFERRED']);
  });
});
