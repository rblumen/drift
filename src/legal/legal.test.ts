import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRIVACY_VERSION, TERMS_VERSION, acceptedVersion, isDraft, needsAcceptance } from './versions';
import { parseBlocks } from './markdown';

const DOCS = join(__dirname, '..', '..', 'docs', 'legal');
const read = (f: string) => readFileSync(join(DOCS, f), 'utf8');
const versionLine = (md: string) => /^Version: (\S+)$/m.exec(md)?.[1];

describe('legal documents (spec §5.11)', () => {
  it('each file carries the version the app records', () => {
    expect(versionLine(read('beta-terms.md'))).toBe(TERMS_VERSION);
    expect(versionLine(read('privacy-notice.md'))).toBe(PRIVACY_VERSION);
  });

  it('the recorded version fits profiles.terms_version (1 to 40 characters)', () => {
    expect(acceptedVersion().length).toBeLessThanOrEqual(40);
    expect(acceptedVersion('a', 'b')).toBe('t:a|p:b');
  });

  it('a draft says so on the page, and an approved one does not', () => {
    for (const f of ['beta-terms.md', 'privacy-notice.md']) {
      const md = read(f);
      const banner = /Draft for review\. Not in effect\./.test(md);
      expect(banner).toBe(versionLine(md)!.endsWith('-draft'));
    }
  });

  it('asks for acceptance only when approved and the stored version differs', () => {
    expect(isDraft('1', '2-draft')).toBe(true);
    expect(isDraft('1', '2')).toBe(false);
    expect(needsAcceptance(null, 't:1|p:2', true)).toBe(false);
    expect(needsAcceptance(null, 't:1|p:2', false)).toBe(true);
    expect(needsAcceptance('t:0|p:2', 't:1|p:2', false)).toBe(true);
    expect(needsAcceptance('t:1|p:2', 't:1|p:2', false)).toBe(false);
  });

  it('the Privacy Notice never says signed-in data stays in the browser', () => {
    const md = read('privacy-notice.md');
    expect(md).toMatch(/Drift stores your personal financial data on its servers/);
    expect(md).toMatch(/maintain Drift/);
  });

  it('the Beta Terms cover the §5.11 clauses', () => {
    const md = read('beta-terms.md');
    for (const re of [/not investment, tax or legal advice/i, /as is/i, /Beta software/, /Limitation of liability/,
      /Check every number/, /may start charging/, /waitlist is not an offer/, /reverse engineer/, /Privacy Notice/,
      /United States only/, /governed by the laws/, /feedback/i]) {
      expect(md).toMatch(re);
    }
  });
});

describe('legal markdown', () => {
  it('parses headings, notes, lists, tables and paragraphs', () => {
    const blocks = parseBlocks('# T\n\n> note\n> more\n\n- a\n  b\n- c\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\nOne\ntwo\n');
    expect(blocks).toEqual([
      { kind: 'h', level: 1, text: 'T' },
      { kind: 'note', text: 'note more' },
      { kind: 'ul', items: ['a b', 'c'] },
      { kind: 'table', head: ['x', 'y'], rows: [['1', '2']] },
      { kind: 'p', text: 'One two' },
    ]);
  });

  it('renders both documents with a title and sections', () => {
    for (const f of ['beta-terms.md', 'privacy-notice.md']) {
      const blocks = parseBlocks(read(f));
      expect(blocks[0].kind).toBe('h');
      expect(blocks.filter(b => b.kind === 'h').length).toBeGreaterThan(5);
    }
  });
});
