// @vitest-environment jsdom
// Results → Next steps: "Copy summary for AI" (spec §5.7, #459).
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RebalanceResult } from '../engine/types';
import { mount } from '../testkit/render';
import { CopyAiSummary, copyDeps } from './CopyAiSummary';

const result = {
  householdValue: 1000, flags: [],
  driftSummary: { classes: [], maxDrift: 0, maxProjectedDrift: 0, outOfBandCount: 0 },
} as unknown as RebalanceResult;
const props = { result, accounts: [], resolvedTrades: [], freeCash: 0, plannedWithdrawal: 0 };
const original = { ...copyDeps };
afterEach(() => Object.assign(copyDeps, original));

describe('CopyAiSummary', () => {
  it('copies the summary and says what it holds', async () => {
    const copy = vi.fn().mockResolvedValue(true);
    copyDeps.copy = copy;
    const el = await mount(<CopyAiSummary {...props} />);
    expect(el.textContent).toContain('Drift sends nothing');
    await act(async () => { el.querySelector('button')!.click(); });
    expect(copy).toHaveBeenCalledWith(expect.stringContaining('Household value: $1,000'));
    expect(el.querySelector('button')!.textContent).toBe('Copied');
    expect(el.querySelector('textarea')).toBeNull();
  });

  it('shows the text to copy by hand when the browser refuses', async () => {
    copyDeps.copy = vi.fn().mockResolvedValue(false);
    const el = await mount(<CopyAiSummary {...props} />);
    await act(async () => { el.querySelector('button')!.click(); });
    expect(el.textContent).toContain('blocked copying');
    expect(el.querySelector('textarea')!.value).toContain('Portfolio rebalance summary from Drift');
  });
});
