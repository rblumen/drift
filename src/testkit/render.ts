// Shared mount helper for jsdom UI tests (@vitest-environment jsdom). Imported
// only from *.test.ts(x) files — never from app code — so it is not part of the
// production bundle. Synthetic data only.
//
// `mount(node)` attaches a fresh container to document.body, renders `node`
// inside act(), and returns the container. Every mounted root is unmounted and
// its container removed after each test, so tests need no afterEach of their own.
// The exported `container` is a live binding to the most recent mount.
//
// This module does not touch the module registry: tests that need a fresh module
// graph per test keep their own `vi.resetModules()` + dynamic `import('./App')`
// and pass the result to `mount`.

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach } from 'vitest';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/** The container of the most recent `mount` (live binding; reassigned on each mount). */
export let container: HTMLDivElement;

const mounted: { root: Root; el: HTMLDivElement }[] = [];

export async function mount(node: ReactNode): Promise<HTMLDivElement> {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  mounted.push({ root, el });
  container = el;
  await act(async () => { root.render(node); });
  return el;
}

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, el } = mounted.pop()!;
    await act(async () => { root.unmount(); });
    el.remove();
  }
});
