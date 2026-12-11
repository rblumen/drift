// The label a build shows for itself (footer, trade report, saved portfolio
// file). Production deploys from `main` on every merge (#440), so the live site
// is usually some commits past its last release. The label says exactly that,
// and always carries the commit:
//
//   v0.11.0 (80944af)     the release commit itself
//   v0.11.0+3 (568990a)   three commits after the v0.11.0 release
//   v0.11.0+ (568990a)    after v0.11.0; how far couldn't be counted
//   dev (568990a)         not a production build: local, tests, PR previews (#200)
//
// "Commits after the release" is counted from commit subjects, not tags: the
// /release skill's commit is always `chore(release): vX.Y.Z`, and a build's
// checkout (Vercel clones shallowly, without tags) still has recent subjects.
// Pure functions; vite.config.ts supplies the environment and git output.

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** How many commits `subjects` (newest first) has before the release commit
 *  for `version`: 0 when the newest commit is the release. Null when the
 *  release commit isn't among them. */
export function commitsSinceRelease(subjects: readonly string[], version: string): number | null {
  const release = new RegExp(`^chore\\(release\\): v${escapeRe(version)}(?![\\w.-])`);
  const at = subjects.findIndex(s => release.test(s.trim()));
  return at < 0 ? null : at;
}

/** A production build: Vercel's production environment, or a local build that asks to be one. */
export function isProductionBuild(env: Record<string, string | undefined>): boolean {
  return env.VITE_RELEASE_BUILD === '1' || env.VERCEL_ENV === 'production';
}

const SHA = /^[0-9a-f]{7,40}$/i;

/** The first seven characters of a commit, or 'unknown'. */
export function shortSha(sha: string | undefined): string {
  const s = (sha ?? '').trim();
  return SHA.test(s) ? s.slice(0, 7).toLowerCase() : 'unknown';
}

export interface BuildInfo {
  /** package.json's version: the last release. */
  version: string;
  /** Short commit, or 'unknown'. */
  sha: string;
  /** Commits after the release commit; null when it couldn't be counted. */
  since: number | null;
  production: boolean;
}

export function buildVersion({ version, sha, since, production }: BuildInfo): string {
  const commit = sha && sha !== 'unknown' ? ` (${sha})` : '';
  if (!production || !version || version === '0.0.0') return `dev${commit}`;
  const ahead = since === 0 ? '' : since === null ? '+' : `+${since}`;
  return `v${version}${ahead}${commit}`;
}
