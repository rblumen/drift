// @vitest-environment jsdom
//
// #344: the mobile tab bar is a horizontal WAI-ARIA tablist with roving tabindex,
// so arrow keys must move between tabs (Tab alone only reaches the active one).
import { describe, it, expect, afterEach } from 'vitest';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MobileTabBar, type Tab } from './AppChrome';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root | null = null;

function Harness() {
  const [tab, setTab] = useState<Tab>('overview');
  return <MobileTabBar activeTab={tab} onSelect={setTab} unmappedCount={0} tradeCount={0} />;
}

async function render(): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Harness />); });
}

function tabs(): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
}

function selectedId(): string | undefined {
  return tabs().find(t => t.getAttribute('aria-selected') === 'true')?.id;
}

async function press(el: HTMLElement, key: string): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

afterEach(async () => {
  if (root) { await act(async () => { root!.unmount(); }); root = null; }
  container?.remove();
});

describe('MobileTabBar keyboard navigation (#344)', () => {
  it.each([
    ['ArrowRight', 'overview', 'mtab-accounts'],
    ['ArrowLeft', 'overview', 'mtab-results'],   // wraps to the last tab
    ['End', 'overview', 'mtab-results'],
  ])('%s from %s selects and focuses %s', async (key, _from, expected) => {
    await render();
    await press(tabs()[0], key);
    expect(selectedId()).toBe(expected);
    expect(document.activeElement?.id).toBe(expected);
    const active = tabs().find(t => t.id === expected)!;
    expect(active.tabIndex).toBe(0);
    expect(tabs().filter(t => t.tabIndex === 0)).toHaveLength(1);
  });

  it('ArrowRight wraps from the last tab to the first; Home returns to the first', async () => {
    await render();
    await press(tabs()[0], 'End');
    await press(tabs()[4], 'ArrowRight');
    expect(selectedId()).toBe('mtab-overview');
    await press(tabs()[0], 'ArrowRight');
    await press(tabs()[1], 'Home');
    expect(selectedId()).toBe('mtab-overview');
    expect(document.activeElement?.id).toBe('mtab-overview');
  });

  it('ignores other keys', async () => {
    await render();
    await press(tabs()[0], 'ArrowDown');
    await press(tabs()[0], 'a');
    expect(selectedId()).toBe('mtab-overview');
  });
});
