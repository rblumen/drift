// @vitest-environment jsdom
//
// Issue #307: typed 0 must be kept (not replaced by the default), and negative or
// over-100 entries must be clamped to the schema's range before reaching the store.
import { describe, it, expect, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { StrategyPanel, buildTargets } from './StrategyPanel';
import { parsePct, parseUsd } from './parseInput';
import { DEFAULT_STRATEGY } from '../engine/strategy';
import { ALL_ASSET_CLASSES } from '../engine/types';
import type { AssetClass, Account, Strategy } from '../engine/types';
import { strategySchema } from '../ingest/schema';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('parsePct / parseUsd (#307)', () => {
  it('keeps a typed 0', () => {
    expect(parsePct('0', 5)).toBe(0);
    expect(parseUsd('0', 250)).toBe(0);
  });
  it('falls back only for blank or non-numeric input', () => {
    expect(parsePct('', 5)).toBe(5);
    expect(parsePct('abc', 5)).toBe(5);
    expect(parsePct(undefined, 5)).toBe(5);
    expect(parseUsd('', 250)).toBe(250);
  });
  it('clamps to range and rejects non-finite values', () => {
    expect(parsePct('-5', 5)).toBe(0);
    expect(parsePct('120', 5)).toBe(100);
    expect(parsePct('Infinity', 5)).toBe(5);
    expect(parsePct('0', 50, 1, 100)).toBe(1);
    expect(parseUsd('-10', 250)).toBe(0);
  });
});

describe('buildTargets (#307)', () => {
  it('clamps weights typed as 120 and -20 into 0..1', () => {
    const w = Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, '0'])) as Record<AssetClass, string>;
    w.US_LARGE_CAP = '120';
    w.FIXED_INCOME = '-20';
    const exp = {} as Record<string, boolean>;
    const t = buildTargets(w, exp);
    expect(t.FIXED_INCOME).toBe(0);
    expect(t.US_LARGE_CAP).toBeLessThanOrEqual(1);
    for (const ac of ALL_ASSET_CLASSES) {
      expect(t[ac]).toBeGreaterThanOrEqual(0);
      expect(t[ac]).toBeLessThanOrEqual(1);
    }
  });
});

const ACCOUNTS: Account[] = [{ id: 'a1', name: 'Brokerage', institution: 'Schwab', type: 'TAXABLE' }];
const ZERO_WEIGHTS = Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, 0])) as Record<AssetClass, number>;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

async function typeAndBlur(label: string, value: string, saved: Strategy[]) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <StrategyPanel
        strategy={DEFAULT_STRATEGY}
        setStrategy={s => { saved.push(s); }}
        accounts={ACCOUNTS}
        currentWeights={ZERO_WEIGHTS}
      />,
    );
  });
  const input = container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
}

describe('StrategyPanel numeric fields (#307)', () => {
  it('keeps an absolute tolerance of 0', async () => {
    const saved: Strategy[] = [];
    await typeAndBlur('Absolute tolerance (percentage points)', '0', saved);
    expect(saved.at(-1)!.toleranceAbs).toBe(0);
  });

  it('keeps a relative tolerance of 0', async () => {
    const saved: Strategy[] = [];
    await typeAndBlur('Relative tolerance (percent of target)', '0', saved);
    expect(saved.at(-1)!.toleranceRel).toBe(0);
  });

  it('keeps a minimum trade of 0', async () => {
    const saved: Strategy[] = [];
    await typeAndBlur('Minimum trade size (dollars)', '0', saved);
    expect(saved.at(-1)!.minTradeUsd).toBe(0);
  });

  it('clamps a negative tolerance and an over-100 tolerance so the saved strategy stays valid', async () => {
    const neg: Strategy[] = [];
    await typeAndBlur('Absolute tolerance (percentage points)', '-5', neg);
    expect(neg.at(-1)!.toleranceAbs).toBe(0);
    expect(strategySchema.safeParse(neg.at(-1)).success).toBe(true);
    act(() => root?.unmount());
    container?.remove();

    const big: Strategy[] = [];
    await typeAndBlur('Absolute tolerance (percentage points)', '250', big);
    expect(big.at(-1)!.toleranceAbs).toBe(1);
    expect(strategySchema.safeParse(big.at(-1)).success).toBe(true);
  });
});
