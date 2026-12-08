// @vitest-environment jsdom
//
// #334 — the Strategy tab's risk and diversification gauges use the engine's
// metrics (engine/metrics.ts), not a local copy with its own normalization.
import { describe, it, expect, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { StrategyPanel } from './StrategyPanel';
import { DEFAULT_STRATEGY } from '../engine/strategy';
import { aggressiveness, diversification } from '../engine/metrics';
import { ALL_ASSET_CLASSES } from '../engine/types';
import type { AssetClass, Strategy } from '../engine/types';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ZERO = Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, 0])) as Record<AssetClass, number>;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
});

async function render(strategy: Strategy) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <StrategyPanel strategy={strategy} setStrategy={() => {}} accounts={[]} currentWeights={ZERO} />,
    );
  });
}

/** Gauge knob positions (percent from the left): [risk, diversification]. */
function knobs(): number[] {
  return [...container!.querySelectorAll<HTMLDivElement>('div.rounded-full.bg-white.border-2')]
    .map(el => parseFloat(el.style.left));
}

describe('StrategyPanel gauges use engine metrics (#334)', () => {
  it('places the diversification knob at the engine diversification score', async () => {
    await render(DEFAULT_STRATEGY);
    const expected = Math.min(Math.max(100 - Math.round((1 - diversification(DEFAULT_STRATEGY.targets)) * 100), 2), 98);
    expect(knobs()[1]).toBe(expected);
  });

  it('reads growth vs defensive from the engine aggressiveness score', async () => {
    await render(DEFAULT_STRATEGY);
    const growth = aggressiveness(DEFAULT_STRATEGY.targets) * 100;
    expect(container!.textContent).toContain(`${growth.toFixed(0)}% growth · ${(100 - growth).toFixed(0)}% defensive`);
  });
});
