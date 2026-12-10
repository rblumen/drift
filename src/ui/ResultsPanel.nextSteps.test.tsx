// @vitest-environment jsdom
// Results → Next steps: the drift alert call to action (spec §5.13).
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { RebalanceResult } from '../engine/types';
import { mount } from '../testkit/render';
import { NextStepsSection } from './ResultsPanel';

const props = {
  result: {} as RebalanceResult, accounts: [], resolvedTrades: [], freeCash: 0, plannedWithdrawal: 0,
  reminder: {}, setReminder: () => {}, onSave: () => {},
};
const cta = (el: Element) => el.querySelector('[data-alert-cta]');

describe('Next steps: drift alert', () => {
  it('is absent for guests and where alerts are not available', async () => {
    const el = await mount(<NextStepsSection {...props} />);
    expect(cta(el)).toBeNull();
    expect(el.textContent).not.toContain('drift alert');
  });

  it('offers to set an alert, and opens the settings', async () => {
    const open = vi.fn();
    const el = await mount(<NextStepsSection {...props} alertCta={{ on: false, open }} />);
    const button = cta(el)!.querySelector('button')!;
    expect(button.textContent).toBe('Set a drift alert');
    await act(async () => { button.click(); });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('says so when the alert is already on', async () => {
    const el = await mount(<NextStepsSection {...props} alertCta={{ on: true, open: () => {} }} />);
    expect(cta(el)!.textContent).toContain('Your drift alert is on');
    expect(cta(el)!.querySelector('button')!.textContent).toBe('Manage drift alert');
  });
});
