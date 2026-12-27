// Versions of the Beta Terms and Privacy Notice (spec §5.11, #460).
//
// The documents themselves are docs/legal/*.md; each has a "Version:" line that
// must equal the value here (legal.test.ts). A signed-in user accepts both by
// version, stored in profiles.terms_version (at most 40 characters).
//
// While either version ends in "-draft", the documents are not in effect: the
// pages say so, and the acceptance gate stays off, so nobody is asked to accept
// text the owner hasn't approved. Approving them means dropping "-draft" here
// and in the files, and removing the draft banner from each file.

export const TERMS_VERSION = '2026-12-26-draft';
export const PRIVACY_VERSION = '2026-12-26-draft';

/** What profiles.terms_version records: both documents' versions. */
export function acceptedVersion(terms = TERMS_VERSION, privacy = PRIVACY_VERSION): string {
  return `t:${terms}|p:${privacy}`;
}

export function isDraft(terms = TERMS_VERSION, privacy = PRIVACY_VERSION): boolean {
  return terms.endsWith('-draft') || privacy.endsWith('-draft');
}

/** Must this user accept before continuing? Never while the documents are drafts. */
export function needsAcceptance(stored: string | null | undefined, current = acceptedVersion(), draft = isDraft()): boolean {
  return !draft && stored !== current;
}
