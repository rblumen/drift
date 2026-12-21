import { execSync } from 'child_process'
// vitest/config's defineConfig includes the `test` block in its options type;
// vite's own does not and rejects this config under tsc.
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import pkg from './package.json'
import { buildVersion, commitsSinceRelease, isProductionBuild, shortSha } from './build/buildVersion'
import { connectSrcPolicy } from './build/supabaseCsp'

function git(args: string): string | null {
  try { return execSync(`git ${args}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
  catch { return null; }
}

// The commit this build is of: Vercel's own value when it gives one, else git's.
const sha = shortSha(process.env.VERCEL_GIT_COMMIT_SHA ?? git('rev-parse HEAD') ?? undefined);

// Recent commit subjects, newest first, to count commits since the release
// (build/buildVersion.ts). Without a usable checkout, the build's own commit
// message still tells a release commit from any other.
const subjects = git('log --format=%s -n 300')?.split('\n')
  ?? (process.env.VERCEL_GIT_COMMIT_MESSAGE ? [process.env.VERCEL_GIT_COMMIT_MESSAGE.split('\n')[0]] : []);

// What the build calls itself: `v0.11.0+3 (568990a)` in production, `dev (sha)`
// everywhere else (#200: only production may show a version; #440: production
// deploys from main, so the label also says how far past the release it is).
const label = buildVersion({
  version: pkg.version,
  sha,
  since: commitsSinceRelease(subjects, pkg.version),
  production: isProductionBuild(process.env),
});

// Narrows the vercel.json CSP header's connect-src to this build's Supabase
// host with a second, <meta> policy (see build/supabaseCsp.ts). Computed once
// at config load so a malformed VITE_SUPABASE_URL fails the build up front.
const metaCsp = connectSrcPolicy(process.env.VITE_SUPABASE_URL);

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'drift-connect-src-csp',
      transformIndexHtml: () => [
        { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: metaCsp }, injectTo: 'head-prepend' },
      ],
    },
  ],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __COMMIT_SHA__:  JSON.stringify(sha),
    __BUILD_VERSION__: JSON.stringify(label),
  },
  test: {
    environment: 'node',
    // api/ tests run here too (Node environment, same as the functions' runtime).
    // docs/ holds the roadmap's sync check against the build plan.
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'api/**/*.test.ts', 'scripts/**/*.test.ts', 'docs/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      // Coverage is scoped to the pure engine — the only code with a
      // contractual obligation to PRINCIPLES.md. Thresholds start lenient.
      include: ['src/engine/**'],
      thresholds: {
        lines: 80,
        functions: 80,
        statements: 80,
        branches: 80,
      },
    },
  },
})
