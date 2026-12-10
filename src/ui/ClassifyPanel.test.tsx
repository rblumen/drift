// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { act } from 'react';
import { mount } from '../testkit/render';
import { ClassifyPanel } from './ClassifyPanel';
import type { Account, FundDecomposition, Position } from '../engine/types';

const ACCOUNTS: Account[] = [{ id: 'a1', name: 'IRA', institution: 'Vanguard', type: 'TRADITIONAL_IRA' }];

function panel(
  positions: Position[],
  decompositions: Record<string, FundDecomposition> = {},
  setDecompositions: (d: Record<string, FundDecomposition>) => void = () => {},
) {
  return (
    <ClassifyPanel
      accounts={ACCOUNTS}
      positions={positions}
      tickerOverrides={{}}
      setTickerOverrides={() => {}}
      decompositions={decompositions}
      setDecompositions={setDecompositions}
    />
  );
}

describe('ClassifyPanel target-date suggestions (#331)', () => {
  it('labels a named ticker from the fixed table as estimated, not known', async () => {
    const el = await mount(panel([{ accountId: 'a1', ticker: 'VFORX', marketValue: 10_000 }]));
    expect(el.textContent).toContain('Target-date fund · estimated');
    expect(el.textContent).not.toContain('known blend');

    const link = [...el.querySelectorAll('button')].find(b => b.textContent === 'Edit the mix')!;
    await act(async () => { link.click(); });
    expect(el.textContent).toContain("Verify on the fund's fact sheet page.");
  });

  it('accepts the estimate in one step and shows the mix beforehand (#396)', async () => {
    const saved: Record<string, FundDecomposition>[] = [];
    const el = await mount(panel([{ accountId: 'a1', ticker: 'VFORX', marketValue: 10_000 }], {}, d => saved.push(d)));
    expect(el.textContent).not.toContain('Use estimated decomposition');
    expect(el.textContent).toMatch(/\d+%/);
    const accept = [...el.querySelectorAll('button')].find(b => b.textContent === 'Accept the estimate')!;
    await act(async () => { accept.click(); });
    expect(saved).toHaveLength(1);
    expect(Object.keys(saved[0].VFORX).length).toBeGreaterThan(1);
    expect(el.textContent).not.toContain('Apply decomposition');
  });

  it('labels a fund matched by description the same way', async () => {
    const el = await mount(panel([
      { accountId: 'a1', ticker: 'ZZTDX', description: 'ACME TARGET DATE 2040 FUND', marketValue: 10_000 },
    ]));
    expect(el.textContent).toContain('Target-date fund · estimated');
  });
});

describe('ClassifyPanel blended-fund weights that do not add up (#321)', () => {
  const HELD: Position[] = [{ accountId: 'a1', ticker: 'BLEND', marketValue: 10_000 }];

  it('shows an error and scales to 100% only when asked', async () => {
    const saved: Record<string, FundDecomposition>[] = [];
    const el = await mount(panel(HELD, { BLEND: { US_LARGE_CAP: 0.6, FIXED_INCOME: 0.2 } }, d => saved.push(d)));
    const alert = el.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('These weights add up to 80.0%, not 100%. A class may be missing');
    expect(saved).toHaveLength(0);

    const scale = [...alert.querySelectorAll('button')].find(b => b.textContent === 'Scale to 100%')!;
    await act(async () => { scale.click(); });
    expect(saved).toHaveLength(1);
    expect(saved[0].BLEND.US_LARGE_CAP).toBeCloseTo(0.75, 12);
    expect(saved[0].BLEND.FIXED_INCOME).toBeCloseTo(0.25, 12);
  });

  it('offers the editor, which will not apply until the weights reach 100%', async () => {
    const el = await mount(panel(HELD, { BLEND: { US_LARGE_CAP: 0.6, FIXED_INCOME: 0.2 } }));
    const edit = [...el.querySelectorAll('[role="alert"] button')].find(b => b.textContent === 'Edit the mix') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    expect(el.textContent).toContain('(must be ~100%)');
    const apply = [...el.querySelectorAll('button')].find(b => b.textContent === 'Apply decomposition') as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
  });

  it('shows no error for a blend that adds up', async () => {
    const el = await mount(panel(HELD, { BLEND: { US_LARGE_CAP: 0.6, FIXED_INCOME: 0.4 } }));
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });
});
