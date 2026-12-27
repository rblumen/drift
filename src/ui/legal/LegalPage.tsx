// /terms and /privacy (spec §5.11, #460): the Beta Terms and Privacy Notice,
// rendered from docs/legal/*.md so the reviewed text is the text shown. Guests can
// read them; nothing here loads Supabase or sends anything.
import termsSource from '../../../docs/legal/beta-terms.md?raw';
import privacySource from '../../../docs/legal/privacy-notice.md?raw';
import { Markdown } from '../../legal/markdown';
import { navigate } from '../../routes';
import { DriftWordmark } from '../Logo';
import { IconChevronRight } from '../icons';

function LegalShell({ source }: { source: string }) {
  return (
    <div className="min-h-screen bg-paper text-ink">
      <header className="border-b border-line">
        <div className="mx-auto flex h-14 max-w-2xl items-center px-4">
          <a href="/" aria-label="Drift home" onClick={e => { e.preventDefault(); navigate('home'); }}>
            <DriftWordmark height={26} />
          </a>
          <a href="/" onClick={e => { e.preventDefault(); navigate('home'); }}
            className="ml-auto inline-flex min-h-[44px] items-center gap-1 px-1.5 text-[13px] font-medium text-brand hover:underline">
            <IconChevronRight size={14} className="rotate-180" />
            Back to Drift
          </a>
        </div>
      </header>
      <main className="mx-auto max-w-2xl px-4 py-6 text-[15px] leading-relaxed text-muted-1 sm:py-10">
        <Markdown source={source} />
        <p className="mt-10 text-[13px]">
          <a href="/terms" className="text-brand underline underline-offset-2">Beta Terms</a>
          {' · '}
          <a href="/privacy" className="text-brand underline underline-offset-2">Privacy Notice</a>
        </p>
      </main>
    </div>
  );
}

export function TermsPage() { return <LegalShell source={termsSource} />; }
export function PrivacyPage() { return <LegalShell source={privacySource} />; }
