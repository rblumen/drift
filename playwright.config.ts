// Phone-viewport smoke tests (spec-account-linking §5.10, M6b #454).
//
// Guest mode only: the tests load a synthetic fixture into a production build
// served on localhost, and nothing leaves the browser. Signed-in flows (sign in,
// link, sync) need live Supabase and SnapTrade, so they stay in the real-device
// pass on the M6b tracking issue (#455).
import { defineConfig, devices } from '@playwright/test';

const PORT = 4173;

export default defineConfig({
  testDir: 'e2e',
  // Screenshot capture (e2e/screens.capture.ts) runs only on request.
  testMatch: process.env.CAPTURE_SCREENS ? /\.capture\.ts$/ : /\.spec\.ts$/,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    // No request leaves localhost: tests/fixture.ts fails any that tries.
    serviceWorkers: 'block',
  },
  projects: [
    // iPhone Safari at the §5.10 minimum width (375 px).
    { name: 'iphone', use: { ...devices['iPhone 13 Mini'] } },
    // Android Chrome.
    { name: 'android', use: { ...devices['Pixel 7'] } },
    // Desktop, for before/after screenshots only (no layout change may leak up).
    ...(process.env.CAPTURE_SCREENS ? [{ name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } }] : []),
  ],
  webServer: {
    // A production build, as deployed. VITE_SUPABASE_URL is left unset, so the
    // app runs in guest mode with signed-in features off.
    command: `npm run build && npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
