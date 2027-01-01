import { describe, expect, it, vi } from 'vitest';
import type { Account, Position } from '../engine/types';
import { DEFAULT_STRATEGY } from '../engine/strategy';
import { rebalance } from '../engine/rebalance';
import { resolveTradeVehicles } from '../engine/resolve';
import { makeClassifier } from '../engine/classify';
import { AC_LABEL } from './fmt';
import { buildAiSummary, copyText, htmlToText } from './aiSummary';

// Synthetic household (spec §5.7, #459).
const ACCOUNTS: Account[] = [
  { id: 'a', name: 'Brokerage A', institution: 'Broker', type: 'TAXABLE' },
  { id: 'b', name: 'Alex IRA', institution: 'Broker', type: 'TRADITIONAL_IRA' },
];
const POSITIONS: Position[] = [
  { accountId: 'a', ticker: 'FXAIX', marketValue: 200_000 },
  { accountId: 'b', ticker: 'FSKAX', marketValue: 300_000 },
  { accountId: 'b', ticker: 'FZILX', marketValue: 50_000 },
];
const STRATEGY = { ...DEFAULT_STRATEGY, toleranceAbs: 0, minTradeUsd: 1 };
const NOW = new Date(2027, 0, 15, 9, 30);

function summary(positions = POSITIONS, freeCash = 0) {
  const result = rebalance(ACCOUNTS, positions, STRATEGY, {}, {}, freeCash, 0);
  const trades = resolveTradeVehicles(result.trades, positions, {}, makeClassifier(), STRATEGY.targets);
  return { text: buildAiSummary(result, ACCOUNTS, trades, freeCash, 0, NOW), result, trades };
}

describe('Copy summary for AI', () => {
  it('lists allocation vs targets, drift and the trades by account', () => {
    const { text, result, trades } = summary();
    expect(text).toContain('Portfolio rebalance summary from Drift, 2027-01-15');
    expect(text).toContain('Household value: $550,000');
    expect(text).toContain('Allocation vs targets');
    for (const c of result.driftSummary.classes) expect(text).toContain(`- ${AC_LABEL[c.assetClass]}: `);
    expect(trades.length).toBeGreaterThan(0);
    expect(text).toContain(`Suggested trades (${trades.length})`);
    expect(text).toContain('Brokerage A (Taxable)');
    expect(text).toMatch(/^- (Buy|Sell) \$[\d,]+ of .+ \(.+\)/m);
    expect(text).toContain('not financial advice');
  });

  it('carries the notes as plain text, with no markup', () => {
    const { text } = summary();
    expect(text).toContain('Notes from Drift');
    expect(text).toMatch(/Taxable sale: Selling \$[\d,]+ of .+ in Brokerage A/);
    expect(text).not.toMatch(/<[a-z/]/i);
    expect(text).not.toMatch(/&(amp|lt|gt|quot);/);
  });

  it('says so when no trades are needed', () => {
    const { text } = summary([{ accountId: 'a', ticker: 'FXAIX', marketValue: 0 }], 0);
    expect(text).toContain('Suggested trades (0)');
  });

  it('turns flag HTML into readable text', () => {
    expect(htmlToText('<div><strong>A:</strong> x &amp; <em>y</em><ul><li>one</li><li>two</li></ul></div>'))
      .toBe('A: x & y\n  - one\n  - two');
  });

  it('copies through the clipboard and reports a refusal', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    expect(await copyText('hi', { clipboard: { writeText } } as unknown as Navigator)).toBe(true);
    expect(writeText).toHaveBeenCalledWith('hi');
    expect(await copyText('hi', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('no')) } } as unknown as Navigator)).toBe(false);
    expect(await copyText('hi', {} as Navigator)).toBe(false);
  });
});
