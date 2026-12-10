// A saved strategy's placement lists are trimmed to two choices on load (#419).
import { describe, it, expect } from 'vitest';
import { parseStrategy } from './schema';
import { DEFAULT_STRATEGY } from '../engine/strategy';

const saved = (placement: Record<string, string[]>) =>
  parseStrategy({ ...DEFAULT_STRATEGY, placement });

describe('placement lists on load (#419)', () => {
  it('drops a third choice from an older save', () => {
    const s = saved({ US_LARGE_CAP: ['TAX_FREE', 'TAX_DEFERRED', 'TAXABLE'], EMERGING_INTL: ['TAXABLE', 'TAX_FREE', 'TAX_DEFERRED'] });
    expect(s.placement.US_LARGE_CAP).toEqual(['TAX_FREE', 'TAX_DEFERRED']);
    expect(s.placement.EMERGING_INTL).toEqual(['TAXABLE', 'TAX_FREE']);
  });

  it('keeps shorter lists, and "no preference", as saved', () => {
    const s = saved({ FIXED_INCOME: ['TAXABLE'], US_MID_CAP: [], CASH: ['TAXABLE', 'TAX_ADVANTAGED'] });
    expect(s.placement.FIXED_INCOME).toEqual(['TAXABLE']);
    expect(s.placement.US_MID_CAP).toEqual([]);
    expect(s.placement.CASH).toEqual(['TAXABLE', 'TAX_ADVANTAGED']);
  });

  it('backfills a class the save never listed with a two-choice default', () => {
    const s = saved({ FIXED_INCOME: ['TAXABLE'] });
    expect(s.placement.US_SMALL_CAP).toEqual(['TAX_FREE', 'TAX_DEFERRED']);
  });
});
