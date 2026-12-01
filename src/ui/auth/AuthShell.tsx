// Shared layout for the M4 pages (sign-in, confirm, set password, profile,
// waitlist): wordmark, a centered card, and a visible "Back to Drift" link
// (the wordmark also goes home, but people don't expect it to). Mobile-first
// (spec §5.10). Brand tokens from tailwind.config.js.

import type { ReactNode } from 'react';
import { DriftWordmark } from '../Logo';
import { IconChevronRight } from '../icons';
import { navigate } from '../../routes';

export function AuthShell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="min-h-screen bg-paper text-ink">
      <header className="border-b border-line">
        <div className="mx-auto flex h-14 max-w-md items-center px-4">
          <a
            href="/"
            aria-label="Drift home"
            className="rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-300"
            onClick={e => { e.preventDefault(); navigate('home'); }}
          >
            <DriftWordmark height={26} />
          </a>
          <a
            href="/"
            className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-1 text-[13px] font-medium text-brand hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-300"
            onClick={e => { e.preventDefault(); navigate('home'); }}
          >
            <IconChevronRight size={14} className="rotate-180" />
            Back to Drift
          </a>
        </div>
      </header>
      <main className="mx-auto max-w-md px-4 py-6 sm:py-10">
        <div className="rounded-lg border border-line bg-white p-5 sm:p-6">
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <div className="mt-4 text-[15px] leading-relaxed text-muted-1">{children}</div>
        </div>
      </main>
    </div>
  );
}

/** Placeholder body until the page's PR lands (M4, #272). */
export function ComingSoon() {
  return (
    <>
      <p>This page isn't ready yet.</p>
      <p className="mt-4">
        <a
          href="/"
          className="font-medium text-brand underline"
          onClick={e => { e.preventDefault(); navigate('home'); }}
        >
          Back to Drift
        </a>
      </p>
    </>
  );
}
