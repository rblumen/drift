// M4 exit check (#272): no screen a signed-in user can see says their data never
// leaves the browser. Signed-in (and loading) screens must not use any of the
// guest-only phrases. Guest wording itself is not pinned. Also pins index.html
// (seen by everyone) to wording that is true in both modes.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../sync/session';

let session: SessionState = { status: 'guest' };
vi.mock('../sync/session', () => ({ useSession: () => session }));

import { WorkflowRail, type RailStep } from './WorkflowRail';
import { OverviewPanel } from './OverviewPanel';
import { FooterPrivacyNote, shareText } from './privacyCopy';
import { ReminderPanel } from './ReminderPanel';
import { LandingPage } from './LandingPage';

const GUEST_ONLY_PHRASES = [
  /never leaves/i,
  /nothing leaves/i,
  /no data leaves/i,
  /fully private/i,
  /all computation is local/i,
  /runs entirely in your browser/i,
  /runs in your browser/i,
  /stored locally/i,
  /no account/i,
  /no personal data/i,
];

const steps: RailStep[] = [
  { id: 'overview', label: 'Overview', n: '01', done: false },
  { id: 'accounts', label: 'Accounts', n: '02', done: false },
];

function rail(): string {
  return renderToStaticMarkup(
    <WorkflowRail
      steps={steps} activeTab="overview" onSelect={() => {}}
      tabRefs={{ current: { overview: null, accounts: null, positions: null, classify: null, strategy: null, results: null } }}
      onKeyDown={() => {}} onBackHome={() => {}} onSave={() => {}} onLoad={() => {}}
      onReset={() => {}} onHowItWorks={() => {}}
    />,
  );
}

function overview(): string {
  return renderToStaticMarkup(
    <OverviewPanel
      accounts={[]} positions={[]} unmappedCount={0} householdValue={0}
      driftMaxAbs={0} driftOutOfBand={0} familyRows={[]} onNavigate={() => {}}
    />,
  );
}

const footer = () => renderToStaticMarkup(<footer><FooterPrivacyNote /></footer>);
const reminderPanel = () => renderToStaticMarkup(
  <ReminderPanel reminder={{ intervalMonths: 6 } as never} setReminder={() => {}} />,
);
const landing = () => renderToStaticMarkup(<LandingPage onEnter={() => {}} />);

describe('privacy copy by mode', () => {
  beforeEach(() => { session = { status: 'guest' }; });

  describe.each([
    ['signed in', { status: 'signedIn', userId: 'u1', email: 'someone@example.com' } as SessionState],
    ['session loading', { status: 'loading' } as SessionState],
  ])('%s', (_name, state) => {
    beforeEach(() => { session = state; });

    for (const [label, render] of [['WorkflowRail', rail], ['OverviewPanel', overview], ['footer', footer], ['LandingPage', landing], ['ReminderPanel', reminderPanel]] as const) {
      it(`${label} has none of the guest-only phrases`, () => {
        const html = render();
        for (const phrase of GUEST_ONLY_PHRASES) expect(html).not.toMatch(phrase);
      });
    }

    it('share text has none of the guest-only phrases (#311)', () => {
      for (const phrase of GUEST_ONLY_PHRASES) expect(shareText(true)).not.toMatch(phrase);
    });

    it('says where the data lives', () => {
      expect(overview()).toMatch(/Drift account/);
      expect(rail()).toMatch(/Drift account/);
    });
  });
});

describe('guest wording is kept for guests (#311)', () => {
  beforeEach(() => { session = { status: 'guest' }; });
  it('reminder panel and share text still say it is local / in the browser', () => {
    expect(reminderPanel()).toMatch(/Stored locally/);
    expect(shareText(false)).toMatch(/entirely in your browser/);
  });
});

describe('index.html (seen by every visitor)', () => {
  const html = readFileSync(join(__dirname, '..', '..', 'index.html'), 'utf8');
  const descriptions = [...html.matchAll(/<meta [^>]*(?:name|property)="(?:description|og:description|twitter:description)"[^>]*content="([^"]*)"/g)].map(m => m[1]);

  it('finds the description, og and twitter tags', () => {
    expect(descriptions).toHaveLength(3);
  });

  it('makes no unscoped "never leaves" claim', () => {
    expect(html).not.toMatch(/never leaves/i);
    expect(html).not.toMatch(/no backend/i);
  });

  it('scopes any "runs entirely in your browser" to guest mode', () => {
    for (const text of descriptions) {
      for (const sentence of text.split(/(?<=[.!?])\s+/)) {
        if (/entirely in your browser/i.test(sentence)) expect(sentence).toMatch(/guest mode/i);
      }
    }
  });
});
