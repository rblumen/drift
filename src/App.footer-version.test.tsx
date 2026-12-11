// @vitest-environment jsdom
//
// Regression coverage for issue #200: the footer previously rendered
// `v{__APP_VERSION__} ({__COMMIT_SHA__})` on every build, which falsely
// claimed a release version on builds that weren't one (local dev, PR
// previews). The footer now shows __BUILD_VERSION__ (build/buildVersion.ts,
// #440): a version only on a production build, "dev (sha)" everywhere else.
//
// __BUILD_VERSION__ is a compile-time constant substituted via vite's
// `define`, so it can't be flipped per-test. The test environment is never a
// production build (no VERCEL_ENV=production, no VITE_RELEASE_BUILD), so the
// label here is the "dev" one, matching real dev/CI/preview builds. The
// production forms are covered in api/_tests/buildVersion.test.ts.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { buildState, saveState } from './store';
import { DEFAULT_STRATEGY } from './engine/strategy';
import type { Account, Position } from './engine/types';
import { mount } from './testkit/render';
// Warm the App module graph at collect time (see App.demo-mode.test.tsx, #175).
import './App';

const REAL_ACCOUNT: Account = {
  id: 'real1', name: 'My Real Brokerage', institution: 'Schwab', type: 'TAXABLE',
};
const REAL_POSITION: Position = { accountId: 'real1', ticker: 'VTI', marketValue: 1000 };


function seedRealPortfolio(): void {
  saveState(buildState({ accounts: [REAL_ACCOUNT], positions: [REAL_POSITION], strategy: DEFAULT_STRATEGY, tickerOverrides: {} }));
}

async function renderApp(): Promise<void> {
  const { default: App } = await import('./App');
  await mount(<App />);
}

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe('#200 — footer does not claim a release version on non-release builds', () => {
  it('renders "dev (sha)" instead of a version number on a build that is not production', async () => {
    seedRealPortfolio();
    await renderApp();
    const footer = document.querySelector('footer');
    expect(footer, 'footer not found').toBeTruthy();
    const text = footer!.textContent ?? '';

    // Never claims a version number on a non-release build.
    expect(text).not.toMatch(/v\d+\.\d+\.\d+/);

    // Shows the "dev" tag, with the commit sha in parens unless it's unknown.
    if (__COMMIT_SHA__ && __COMMIT_SHA__ !== 'unknown') {
      expect(text).toContain(`dev (${__COMMIT_SHA__})`);
    } else {
      expect(text).toContain('dev');
      expect(text).not.toMatch(/dev \(/);
    }
  });
});
