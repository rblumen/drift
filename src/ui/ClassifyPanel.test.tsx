// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { act } from 'react';
import { mount } from '../testkit/render';
import { ClassifyPanel } from './ClassifyPanel';
import type { Account, Position } from '../engine/types';

const ACCOUNTS: Account[] = [{ id: 'a1', name: 'IRA', institution: 'Vanguard', type: 'TRADITIONAL_IRA' }];

function panel(positions: Position[]) {
  return (
    <ClassifyPanel
      accounts={ACCOUNTS}
      positions={positions}
      tickerOverrides={{}}
      setTickerOverrides={() => {}}
      decompositions={{}}
      setDecompositions={() => {}}
    />
  );
}

describe('ClassifyPanel target-date suggestions (#331)', () => {
  it('labels a named ticker from the fixed table as estimated, not known', async () => {
    const el = await mount(panel([{ accountId: 'a1', ticker: 'VFORX', marketValue: 10_000 }]));
    expect(el.textContent).toContain('Target-date fund · estimated');
    expect(el.textContent).not.toContain('known blend');

    const link = [...el.querySelectorAll('button')].find(b => b.textContent === 'Use estimated decomposition')!;
    await act(async () => { link.click(); });
    expect(el.textContent).toContain("Verify on the fund's fact sheet page.");
  });

  it('labels a fund matched by description the same way', async () => {
    const el = await mount(panel([
      { accountId: 'a1', ticker: 'ZZTDX', description: 'ACME TARGET DATE 2040 FUND', marketValue: 10_000 },
    ]));
    expect(el.textContent).toContain('Target-date fund · estimated');
  });
});
