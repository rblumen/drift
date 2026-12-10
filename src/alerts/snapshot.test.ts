import { describe, it, expect } from 'vitest';
import { summarizeDrift } from '../engine/driftSummary';
import { zeroByClass } from '../engine/utils';
import type { AssetClass, Strategy } from '../engine/types';
import { evaluateAlert } from './evaluate';
import { buildSnapshot, snapshotDate } from './snapshot';

function weights(w: Partial<Record<AssetClass, number>>): Record<AssetClass, number> {
  return { ...zeroByClass(), ...w };
}

// Synthetic: 60 / 35 / 5 with the 5/25 bands.
const strategy = {
  targets: weights({ US_LARGE_CAP: 0.6, FIXED_INCOME: 0.35, ALTERNATIVES: 0.05 }),
  toleranceAbs: 0.05,
  toleranceRel: 0.25,
  minTradeUsd: 100,
} as unknown as Strategy;

function snapshot(current: Partial<Record<AssetClass, number>>, householdValue = 100_000) {
  const drift = summarizeDrift({
    currentWeights: weights(current), projectedWeights: strategy.targets, strategy, householdValue,
  });
  return buildSnapshot(drift, strategy);
}

describe('buildSnapshot', () => {
  it('records weight, target, band, drift and state per class', () => {
    const s = snapshot({ US_LARGE_CAP: 0.6, FIXED_INCOME: 0.25, ALTERNATIVES: 0.15 });
    expect(Object.keys(s.classes)).toEqual(['US_LARGE_CAP', 'FIXED_INCOME', 'ALTERNATIVES']);
    expect(s.classes.US_LARGE_CAP).toEqual({ weight: 0.6, target: 0.6, tolerance: 0.05, drift: 0, state: 'in' });
    expect(s.classes.FIXED_INCOME).toMatchObject({ weight: 0.25, target: 0.35, tolerance: 0.05, state: 'under' });
    expect(s.classes.FIXED_INCOME.drift).toBeCloseTo(-0.10, 10);
    // 5% target: the relative band (25% of 5% = 1.25 points) is the tighter one.
    expect(s.classes.ALTERNATIVES.tolerance).toBeCloseTo(0.0125, 10);
    expect(s.classes.ALTERNATIVES.state).toBe('over');
    expect(s.inBand).toBe(false);
  });

  it('is in band when every class is', () => {
    const s = snapshot({ US_LARGE_CAP: 0.62, FIXED_INCOME: 0.33, ALTERNATIVES: 0.05 });
    expect(s.inBand).toBe(true);
    expect(Object.values(s.classes).every(c => c.state === 'in')).toBe(true);
  });

  it('agrees with the engine that drift too small to trade is in band', () => {
    // Out of the relative band by weight, but worth under minTradeUsd at $1,000.
    const s = snapshot({ US_LARGE_CAP: 0.585, FIXED_INCOME: 0.35, ALTERNATIVES: 0.065 }, 1_000);
    expect(s.classes.ALTERNATIVES.state).toBe('in');
    expect(s.inBand).toBe(true);
  });

  it('leaves out classes with no weight and no target, and keeps an untargeted holding', () => {
    const s = snapshot({ US_LARGE_CAP: 0.55, FIXED_INCOME: 0.35, ALTERNATIVES: 0.05, CASH: 0.05 });
    expect(Object.keys(s.classes).sort()).toEqual(['ALTERNATIVES', 'CASH', 'FIXED_INCOME', 'US_LARGE_CAP']);
    // Target 0 gives a zero band: any holding worth trading is over.
    expect(s.classes.CASH).toMatchObject({ target: 0, tolerance: 0, state: 'over' });
  });

  it('carries only weights: no dollar values, tickers or names', () => {
    const s = snapshot({ US_LARGE_CAP: 0.6, FIXED_INCOME: 0.25, ALTERNATIVES: 0.15 }, 1_234_567);
    for (const c of Object.values(s.classes)) {
      expect(Object.keys(c).sort()).toEqual(['drift', 'state', 'target', 'tolerance', 'weight']);
      for (const v of Object.values(c)) {
        if (typeof v === 'number') expect(Math.abs(v)).toBeLessThanOrEqual(1);
      }
    }
    expect(JSON.stringify(s)).not.toContain('1234567');
  });

  it('feeds the alert rules', () => {
    const out = snapshot({ US_LARGE_CAP: 0.6, FIXED_INCOME: 0.25, ALTERNATIVES: 0.15 }).classes;
    const days = ['2026-01-05', '2026-01-06', '2026-01-07'].map(date => ({ date, classes: out }));
    const r = evaluateAlert(days, { schedule: 'daily', day: null, rule: 'persistence', windowDays: 5, minDays: 3 }, {});
    expect(r.opened).toEqual(['ALTERNATIVES:over', 'FIXED_INCOME:under']);
  });
});

describe('snapshotDate', () => {
  it('is the US Eastern calendar date', () => {
    // 02:30 UTC on the 6th is still the 5th in New York (winter, UTC−5).
    expect(snapshotDate(new Date('2026-01-06T02:30:00Z'))).toBe('2026-01-05');
    expect(snapshotDate(new Date('2026-01-06T05:00:00Z'))).toBe('2026-01-06');
    // Summer (UTC−4).
    expect(snapshotDate(new Date('2026-07-02T03:59:00Z'))).toBe('2026-07-01');
    expect(snapshotDate(new Date('2026-07-02T04:00:00Z'))).toBe('2026-07-02');
  });
});
