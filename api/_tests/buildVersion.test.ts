// The label a build shows for itself (build/buildVersion.ts; #200, #440).
import { describe, expect, it } from 'vitest';
import { buildVersion, commitsSinceRelease, isProductionBuild, shortSha } from '../../build/buildVersion';

const LOG = [
  'feat(alerts): alerts and history endpoints (#431) (#434)',
  'feat(alerts): daily drift check cron (#431) (#433)',
  'feat(alerts): drift alert rules and snapshot builder (#431) (#432)',
  'chore(release): v0.11.0 (#427)',
  'feat(ui): "By account" mosaic chart (#277) (#426)',
  'chore(release): v0.10.0 (#410)',
];

describe('commitsSinceRelease', () => {
  it('counts the commits after the release commit', () => {
    expect(commitsSinceRelease(LOG, '0.11.0')).toBe(3);
    expect(commitsSinceRelease(LOG.slice(3), '0.11.0')).toBe(0);
  });

  it('is null when the release commit is not in view (a shallow checkout, a version never released)', () => {
    expect(commitsSinceRelease(LOG.slice(0, 2), '0.11.0')).toBeNull();
    expect(commitsSinceRelease(LOG, '0.12.0')).toBeNull();
    expect(commitsSinceRelease([], '0.11.0')).toBeNull();
  });

  it('matches the version exactly', () => {
    expect(commitsSinceRelease(['chore(release): v0.11.01', 'chore(release): v0.11.0-rc.1', 'docs: about chore(release): v0.11.0'], '0.11.0')).toBeNull();
    expect(commitsSinceRelease(['chore(release): v0x11y0'], '0.11.0')).toBeNull(); // dots are not wildcards
    expect(commitsSinceRelease(['chore(release): v0.11.0'], '0.11.0')).toBe(0);
  });
});

describe('buildVersion', () => {
  const prod = { version: '0.11.0', sha: '568990a', production: true };

  it('names the release, how far past it, and the commit', () => {
    expect(buildVersion({ ...prod, since: 0 })).toBe('v0.11.0 (568990a)');
    expect(buildVersion({ ...prod, since: 3 })).toBe('v0.11.0+3 (568990a)');
    expect(buildVersion({ ...prod, since: null })).toBe('v0.11.0+ (568990a)');
  });

  it('never shows a version on a build that is not production', () => {
    expect(buildVersion({ ...prod, since: 0, production: false })).toBe('dev (568990a)');
    expect(buildVersion({ ...prod, since: 3, production: false, sha: 'unknown' })).toBe('dev');
    expect(buildVersion({ ...prod, since: 0, version: '0.0.0' })).toBe('dev (568990a)');
  });

  it('leaves the commit out when it is not known', () => {
    expect(buildVersion({ ...prod, since: 2, sha: 'unknown' })).toBe('v0.11.0+2');
  });
});

describe('isProductionBuild and shortSha', () => {
  it('production is Vercel production, or a build that asks to be one', () => {
    expect(isProductionBuild({ VERCEL_ENV: 'production' })).toBe(true);
    expect(isProductionBuild({ VITE_RELEASE_BUILD: '1' })).toBe(true);
    expect(isProductionBuild({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'main' })).toBe(false);
    expect(isProductionBuild({})).toBe(false);
  });

  it('shortens a real commit and refuses anything else', () => {
    expect(shortSha('568990A1b2c3d4e5f60718293a4b5c6d7e8f9012')).toBe('568990a');
    expect(shortSha('568990a')).toBe('568990a');
    expect(shortSha(undefined)).toBe('unknown');
    expect(shortSha('$VERCEL_GIT_COMMIT_SHA')).toBe('unknown');
  });
});
