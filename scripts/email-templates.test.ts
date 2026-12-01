import { describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
// @ts-expect-error: plain .mjs script, no type declarations
import { TEMPLATES, TEMPLATE_DIR, desiredConfig, changedFields, describe as describeChanges } from './email-templates.mjs';

describe('email-templates push script', () => {
  it('covers every template file in supabase/templates/', () => {
    const files = readdirSync(TEMPLATE_DIR).filter((f) => f.endsWith('.html')).sort();
    expect(TEMPLATES.map((t: { file: string }) => t.file).sort()).toEqual(files);
  });

  it('reads the real templates (they must be plain ASCII)', () => {
    const prod = desiredConfig('production');
    expect(Object.keys(prod)).toHaveLength(TEMPLATES.length * 2);
    expect(prod.mailer_subjects_magic_link).toBe('Your Drift sign-in link');
  });

  it('prefixes staging subjects only', () => {
    expect(desiredConfig('staging').mailer_subjects_recovery).toBe('[staging] Reset your Drift password');
    expect(desiredConfig('production').mailer_subjects_recovery).toBe('Reset your Drift password');
  });

  it('rejects non-ASCII templates and unknown targets', () => {
    expect(() => desiredConfig('production', () => 'Confirm it’s you')).toThrow(/U\+2019.*HTML entity/);
    expect(() => desiredConfig('prod')).toThrow(/Unknown target/);
  });

  it('reports only fields that differ, ignoring line endings', () => {
    const desired = { a: 'x\r\ny', b: 'same', c: 'new' };
    expect(changedFields(desired, { a: 'x\ny', b: 'same', c: 'old' })).toEqual(['c']);
    expect(changedFields(desired, {})).toEqual(['a', 'b', 'c']);
  });

  it('describes changes per template', () => {
    const lines = describeChanges(['mailer_subjects_invite', 'mailer_templates_invite_content']);
    expect(lines.find((l: string) => l.startsWith('invite.html'))).toMatch(/subject \+ body/);
    expect(lines.find((l: string) => l.startsWith('magic-link.html'))).toMatch(/up to date/);
  });
});
