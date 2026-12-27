// @vitest-environment jsdom
// /terms and /privacy render the reviewed docs/legal files (spec §5.11, #460).
import { describe, expect, it } from 'vitest';
import { mount } from '../../testkit/render';
import { PrivacyPage, TermsPage } from './LegalPage';
import { isDraft } from '../../legal/versions';

describe('legal pages', () => {
  it('render the Beta Terms, with the draft banner while a draft', async () => {
    const el = await mount(<TermsPage />);
    expect(el.querySelector('h1')!.textContent).toBe('Drift Beta Terms');
    expect(el.querySelector('[role="note"]')?.textContent?.includes('Not in effect') ?? false).toBe(isDraft());
    expect(el.querySelector('a[href="/privacy"]')).not.toBeNull();
  });

  it('render the Privacy Notice with its tables', async () => {
    const el = await mount(<PrivacyPage />);
    expect(el.querySelector('h1')!.textContent).toBe('Drift Privacy Notice');
    expect(el.querySelectorAll('table').length).toBeGreaterThanOrEqual(2);
    expect(el.textContent).toContain('Drift stores your personal financial data on its servers');
  });
});
