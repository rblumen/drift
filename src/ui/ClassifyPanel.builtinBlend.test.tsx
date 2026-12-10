// @vitest-environment jsdom
//
// Built-in splits for total-international funds on the Classify tab (#417).
import { describe, it, expect } from 'vitest';
import { act } from 'react';
import { mount } from '../testkit/render';
import { ClassifyPanel } from './ClassifyPanel';
import type { Account, AssetClass, FundDecomposition, Position } from '../engine/types';

const ACCOUNTS: Account[] = [{ id: 'a1', name: 'IRA', institution: 'Vanguard', type: 'TRADITIONAL_IRA' }];
const HELD: Position[] = [{ accountId: 'a1', ticker: 'VXUS', marketValue: 100_000 }];

function panel(opts: {
  decompositions?: Record<string, FundDecomposition>;
  tickerOverrides?: Record<string, AssetClass>;
  setDecompositions?: (d: Record<string, FundDecomposition>) => void;
  setTickerOverrides?: (o: Record<string, AssetClass>) => void;
} = {}) {
  return (
    <ClassifyPanel
      accounts={ACCOUNTS}
      positions={HELD}
      tickerOverrides={opts.tickerOverrides ?? {}}
      setTickerOverrides={opts.setTickerOverrides ?? (() => {})}
      decompositions={opts.decompositions ?? {}}
      setDecompositions={opts.setDecompositions ?? (() => {})}
    />
  );
}
const button = (el: Element, label: string) => el.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

describe('ClassifyPanel built-in total-international split (#417)', () => {
  it('shows the fund as blended, with the split marked as a built-in estimate', async () => {
    const el = await mount(panel());
    expect(el.textContent).toContain('Blended funds · 1');
    expect(el.textContent).toContain('Built-in estimate');
    expect(el.textContent).toContain('Developed Intl 74% · Emerging Intl 26%');
    // The charts count the emerging part.
    expect(el.textContent).toContain('$26,000');
  });

  it('counting it as one class stores a class for the ticker, not a split', async () => {
    const overrides: Record<string, AssetClass>[] = [];
    const splits: Record<string, FundDecomposition>[] = [];
    const el = await mount(panel({ setTickerOverrides: o => overrides.push(o), setDecompositions: d => splits.push(d) }));
    await act(async () => { button(el, 'Count VXUS as Developed Intl only')!.click(); });
    expect(overrides).toEqual([{ VXUS: 'DEVELOPED_INTL' }]);
    expect(splits).toEqual([]);
  });

  it('a fund assigned to one class is listed as a single class', async () => {
    const el = await mount(panel({ tickerOverrides: { VXUS: 'DEVELOPED_INTL' } }));
    expect(el.textContent).not.toContain('Blended funds');
    expect(el.textContent).not.toContain('Built-in estimate');
  });

  it("the user's own split replaces the estimate, and removing it goes back to the estimate", async () => {
    const splits: Record<string, FundDecomposition>[] = [];
    const el = await mount(panel({
      decompositions: { VXUS: { DEVELOPED_INTL: 0.8, EMERGING_INTL: 0.2 } },
      setDecompositions: d => splits.push(d),
    }));
    expect(el.textContent).toContain('Developed Intl 80% · Emerging Intl 20%');
    expect(el.textContent).not.toContain('Built-in estimate');
    await act(async () => { button(el, 'Reset VXUS to the built-in estimate')!.click(); });
    expect(splits).toEqual([{}]);
  });
});
