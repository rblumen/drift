// #347: the Strategy tab's target draft, extracted from StrategyPanel as a pure
// module. Synthetic targets only.
import { describe, it, expect } from 'vitest';
import type { AssetClass } from '../engine/types';
import { ALL_ASSET_CLASSES } from '../engine/types';
import {
  PARENT_CLASSES, TOP_LEVEL_CLASSES,
  deriveSplit, splitComposite, isDefaultSplit, buildTargets, normalizeTargets, normalizeToHundredWeights,
  draftWeights, childPct, draftComposite, draftSplits, draftComposites, effectiveLeaves, subTotalPct,
} from './targetsDraft';

const zeros = () => Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, 0])) as Record<AssetClass, number>;
const targets = (t: Partial<Record<AssetClass, number>>) => ({ ...zeros(), ...t });
const blankDraft = () => Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, '0.0'])) as Record<AssetClass, string>;

describe('class lists', () => {
  it('top-level rows exclude every child class and keep the parents', () => {
    for (const p of PARENT_CLASSES) expect(TOP_LEVEL_CLASSES).toContain(p);
    expect(TOP_LEVEL_CLASSES).not.toContain('US_LARGE_CAP');
    expect(TOP_LEVEL_CLASSES).toContain('REAL_ESTATE');
  });
});

describe('deriveSplit', () => {
  it('normalises child weights to proportions', () => {
    expect(deriveSplit('ALTERNATIVES', { CRYPTO: 3, PRECIOUS_METALS: 1 })).toEqual({ CRYPTO: 0.75, PRECIOUS_METALS: 0.25 });
  });
  it('falls back to the default split when the children are all zero', () => {
    expect(deriveSplit('US_TOTAL_MARKET', {})).toEqual({ US_LARGE_CAP: 0.67, US_MID_CAP: 0.25, US_SMALL_CAP: 0.08 });
  });
});

describe('splitComposite', () => {
  it.each([
    [60, { US_LARGE_CAP: '40.2', US_MID_CAP: '15.0', US_SMALL_CAP: '4.8' }],
    [0, { US_LARGE_CAP: '0.0', US_MID_CAP: '0.0', US_SMALL_CAP: '0.0' }],
    [33.3, { US_LARGE_CAP: '22.3', US_MID_CAP: '8.3', US_SMALL_CAP: '2.7' }],
  ])('splits %s%% across the cap tiers, last child takes the remainder', (total, expected) => {
    const out = splitComposite('US_TOTAL_MARKET', total, { US_LARGE_CAP: 0.67, US_MID_CAP: 0.25, US_SMALL_CAP: 0.08 });
    expect(out).toEqual(expected);
  });
  it('never gives the last child a negative value', () => {
    const out = splitComposite('ALTERNATIVES', 10, { CRYPTO: 1.2, PRECIOUS_METALS: 0 });
    expect(out).toEqual({ CRYPTO: '12.0', PRECIOUS_METALS: '0.0' });
  });
});

describe('isDefaultSplit', () => {
  it('accepts the default within rounding and rejects a custom split', () => {
    expect(isDefaultSplit('ALTERNATIVES', { CRYPTO: 0.502, PRECIOUS_METALS: 0.498 })).toBe(true);
    expect(isDefaultSplit('ALTERNATIVES', { CRYPTO: 0.6, PRECIOUS_METALS: 0.4 })).toBe(false);
  });
});

describe('buildTargets', () => {
  it('collapsed parent carries its own weight; its children store 0', () => {
    const w = { ...blankDraft(), FIXED_INCOME: '40', US_TREASURY: '10', REAL_ESTATE: '60' };
    const t = buildTargets(w, { FIXED_INCOME: false });
    expect(t.FIXED_INCOME).toBe(0.4);
    expect(t.US_TREASURY).toBe(0);
    expect(t.REAL_ESTATE).toBe(0.6);
  });
  it('expanded parent stores 0; its children carry', () => {
    const w = { ...blankDraft(), FIXED_INCOME: '40', US_TREASURY: '25', MUNI_BOND: '15' };
    const t = buildTargets(w, { FIXED_INCOME: true });
    expect(t.FIXED_INCOME).toBe(0);
    expect(t.US_TREASURY).toBe(0.25);
    expect(t.MUNI_BOND).toBe(0.15);
  });
  it.each([['-20', 0], ['120', 1], ['', 0], ['abc', 0], ['0', 0], ['12.5', 0.125]])(
    'parses %j as %s (clamped, blank → 0)', (raw, expected) => {
      expect(buildTargets({ ...blankDraft(), CASH: raw }, {}).CASH).toBe(expected);
    },
  );
});

describe('normalizeTargets', () => {
  it('returns the same map when the total is already 1 or not positive', () => {
    const t = targets({ CASH: 1 });
    expect(normalizeTargets(t, 1)).toBe(t);
    expect(normalizeTargets(t, 0)).toBe(t);
  });
  it('rescales to sum to 1', () => {
    const out = normalizeTargets(targets({ CASH: 0.5, REAL_ESTATE: 0.499 }), 0.999);
    expect(out.CASH + out.REAL_ESTATE).toBeCloseTo(1, 12);
  });
});

describe('normalizeToHundredWeights', () => {
  it('scales the leaves to 100 and leaves other keys alone', () => {
    expect(normalizeToHundredWeights({ A: '30', B: '10', X: '7' }, ['A', 'B'])).toEqual({ A: '75.0', B: '25.0', X: '7' });
  });
});

describe('seeding the draft from stored targets', () => {
  const stored = targets({ US_LARGE_CAP: 0.335, US_MID_CAP: 0.125, US_SMALL_CAP: 0.04, FIXED_INCOME: 0.5 });

  it('draftWeights gives one-decimal percent strings', () => {
    const w = draftWeights(stored);
    expect(w.US_LARGE_CAP).toBe('33.5');
    expect(w.FIXED_INCOME).toBe('50.0');
    expect(w.CASH).toBe('0.0');
  });

  it('childPct reads children in percent', () => {
    expect(childPct(stored, 'US_TOTAL_MARKET')).toEqual({ US_LARGE_CAP: 33.5, US_MID_CAP: 12.5, US_SMALL_CAP: 4 });
  });

  it('draftComposite uses the children when they carry weight, else the parent', () => {
    expect(draftComposite(stored, 'US_TOTAL_MARKET')).toBe('50.0');
    expect(draftComposite(stored, 'FIXED_INCOME')).toBe('50.0');
    expect(draftComposite(stored, 'ALTERNATIVES')).toBe('0.0');
  });

  it('draftSplits and draftComposites cover every parent', () => {
    const splits = draftSplits(stored);
    const comps = draftComposites(stored);
    expect(Object.keys(splits).sort()).toEqual([...PARENT_CLASSES].sort());
    expect(Object.keys(comps).sort()).toEqual([...PARENT_CLASSES].sort());
    expect(splits.US_TOTAL_MARKET.US_LARGE_CAP).toBeCloseTo(0.67, 12);
    expect(splits.FIXED_INCOME).toEqual({ US_TREASURY: 0.35, US_CORP_BOND: 0.25, MUNI_BOND: 0.20, TIPS: 0.10, INTL_BOND: 0.10 });
  });
});

describe('reading the draft', () => {
  it('effectiveLeaves swaps an expanded parent for its children', () => {
    const collapsed = effectiveLeaves({});
    expect(collapsed).toContain('US_TOTAL_MARKET');
    expect(collapsed).not.toContain('US_LARGE_CAP');
    const expanded = effectiveLeaves({ US_TOTAL_MARKET: true });
    expect(expanded).not.toContain('US_TOTAL_MARKET');
    expect(expanded).toEqual(expect.arrayContaining(['US_LARGE_CAP', 'US_MID_CAP', 'US_SMALL_CAP']));
  });

  it('subTotalPct sums a parent\'s children, ignoring blanks', () => {
    expect(subTotalPct({ CRYPTO: '2.5', PRECIOUS_METALS: '' }, 'ALTERNATIVES')).toBe(2.5);
  });
});
