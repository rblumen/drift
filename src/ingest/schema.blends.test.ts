import { describe, it, expect } from 'vitest';
import { appStateSchema } from './schema';
import { DEFAULT_STRATEGY } from '../engine/strategy';

const base = {
  version: 1,
  accounts: [{ id: 'a1', name: 'Roth', institution: 'Fidelity', type: 'ROTH_IRA' }],
  positions: [{ accountId: 'a1', ticker: 'BLEND', marketValue: 100 }],
  strategy: DEFAULT_STRATEGY,
  tickerOverrides: {},
};

// #321: a saved blend is repaired on load only when it is off by rounding.
describe('appStateSchema blended-fund weights', () => {
  it('rescales weights that are within rounding of 100%', () => {
    const r = appStateSchema.parse({ ...base, decompositions: { BLEND: { US_LARGE_CAP: 0.597, FIXED_INCOME: 0.398 } } });
    expect(r.decompositions.BLEND.US_LARGE_CAP).toBeCloseTo(0.6, 12);
    expect(r.decompositions.BLEND.FIXED_INCOME).toBeCloseTo(0.4, 12);
  });

  it('keeps weights that are off by more than rounding exactly as saved', () => {
    const r = appStateSchema.parse({ ...base, decompositions: { BLEND: { US_LARGE_CAP: 0.6, FIXED_INCOME: 0.2 } } });
    expect(r.decompositions.BLEND).toEqual({ US_LARGE_CAP: 0.6, FIXED_INCOME: 0.2 });
  });
});
