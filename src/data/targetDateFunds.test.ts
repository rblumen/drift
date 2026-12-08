import { describe, it, expect } from 'vitest';
import { detectTargetDateFund } from './targetDateFunds';

const sum = (c: Record<string, number | undefined>) =>
  Object.values(c).reduce<number>((s, v) => s + (v ?? 0), 0);

describe('detectTargetDateFund', () => {
  it('uses the year passed in, not one read at module load (#331)', () => {
    const desc = 'ACME TARGET DATE 2040 FUND';
    const early = detectTargetDateFund('ZZTDX', desc, 2020)!;
    const late = detectTargetDateFund('ZZTDX', desc, 2040)!;
    expect(early.confidence).toBe('estimated');
    // Closer to the target year → a higher bond share on the glide path.
    expect(late.composition.FIXED_INCOME!).toBeGreaterThan(early.composition.FIXED_INCOME!);
  });

  it('returns glide-path estimates that sum to exactly 1 (#321)', () => {
    for (let year = 2015; year <= 2070; year++) {
      for (const desc of ['ACME TARGET DATE 2035 FUND', 'FIDELITY FREEDOM INDEX 2045', 'VANGUARD TARGET RETIREMENT 2030']) {
        const r = detectTargetDateFund('ZZTDX', desc, year)!;
        expect(sum(r.composition as Record<string, number>)).toBeCloseTo(1, 12);
      }
    }
  });
});
