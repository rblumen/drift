// src/ui/shell/AppChrome.tsx — the app shell's fixed pieces around the panel
// (#329, moved out of App.tsx unchanged): the mobile header and tab bar, the
// context bar, and the footer. The desktop rail is WorkflowRail.tsx. These only
// render and call back; App.tsx owns the state.
import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { DriftWordmark } from '../Logo';
import { FooterPrivacyNote } from '../privacyCopy';
import { IconX, IconInfo, IconDownload, IconUpload } from '../icons';
import { AccountMenu } from '../account/AccountMenu';
import { FEEDBACK_FORM_URL } from '../site';

export type Tab = 'overview' | 'accounts' | 'classify' | 'strategy' | 'results';

export const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'classify', label: 'Classify' },
  { id: 'strategy', label: 'Strategy' },
  { id: 'results',  label: 'Results' },
];

/** Mobile top header (< md): compact wordmark + the four actions, so the rail's
 *  affordances stay reachable on phones (#142). */
export function MobileHeader({ onBackHome, onSave, onLoad, onReset, onHowItWorks, onAlerts }: {
  onBackHome: () => void;
  onSave: () => void;
  onLoad: () => void;
  onReset: () => void;
  onHowItWorks: () => void;
  onAlerts?: () => void;
}) {
  return (
    <div className="md:hidden flex items-center justify-between px-3 py-1.5 bg-white border-b border-line">
      <button
        onClick={onBackHome}
        className="min-h-11 p-0 border-0 bg-transparent cursor-pointer flex items-center"
        title="Back to Drift home"
      >
        <DriftWordmark height={26} />
      </button>
      {/* 40 px buttons 4 px apart: each .tap target is 44 px and none overlap (§5.10). */}
      <div className="flex items-center gap-1">
        <AccountMenu placement="header" onAlerts={onAlerts} />
        <button
          onClick={onSave}
          title="Save portfolio as JSON"
          aria-label="Save portfolio as JSON"
          className="inline-flex items-center justify-center text-muted-1 bg-white border border-line rounded-md w-10 h-10 hover:border-muted-2 hover:text-ink transition-colors tap"
        >
          <IconDownload size={14} />
        </button>
        <button
          onClick={onLoad}
          title="Load portfolio from JSON"
          aria-label="Load portfolio from JSON"
          className="inline-flex items-center justify-center text-muted-1 bg-white border border-line rounded-md w-10 h-10 hover:border-muted-2 hover:text-ink transition-colors tap"
        >
          <IconUpload size={14} />
        </button>
        <button
          onClick={onReset}
          title="Clear all data"
          aria-label="Clear all data"
          className="inline-flex items-center justify-center text-muted-2 bg-white border border-line rounded-md w-10 h-10 hover:border-danger-hover-border hover:text-danger transition-colors tap"
        >
          <IconX size={14} />
        </button>
        <button
          onClick={onHowItWorks}
          title="How Drift works"
          aria-label="How it works"
          className="inline-flex items-center justify-center text-info bg-info-bg border border-info-border rounded-md w-10 h-10 hover:bg-brand-100 transition-colors tap"
        >
          <IconInfo size={14} />
        </button>
      </div>
    </div>
  );
}

/** Mobile horizontal scrollable tab bar (< md) — the legacy #142 pattern. Its own
 *  tablist with mtab-* ids so it doesn't collide with the rail's canonical tab-*
 *  ids that the panel's aria-labelledby references. */
export function MobileTabBar({ activeTab, onSelect, unmappedCount, tradeCount }: {
  activeTab: Tab;
  onSelect: (tab: Tab) => void;
  unmappedCount: number;
  tradeCount: number;
}) {
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // WAI-ARIA tabs pattern for a horizontal tablist with roving tabindex (#344):
  // ArrowLeft/Right move to and activate the neighbouring tab (wrapping), Home/End
  // the first/last. Mirrors the desktop rail, which uses ArrowUp/Down.
  function handleKeyDown(e: KeyboardEvent, index: number) {
    let next: number;
    if (e.key === 'ArrowRight')     next = (index + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home')      next = 0;
    else if (e.key === 'End')       next = TABS.length - 1;
    else return;
    e.preventDefault();
    onSelect(TABS[next].id);
    tabRefs.current[next]?.focus();
  }

  return (
    <nav
      className="md:hidden flex gap-0 overflow-x-auto no-scrollbar bg-white border-b border-line"
      role="tablist"
      aria-label="Workflow sections"
    >
      {TABS.map((tab, i) => {
        const active = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            ref={el => { tabRefs.current[i] = el; }}
            role="tab"
            id={`mtab-${tab.id}`}
            aria-selected={active}
            aria-controls={`panel-${tab.id}`}
            tabIndex={active ? 0 : -1}
            onClick={() => onSelect(tab.id)}
            onKeyDown={e => handleKeyDown(e, i)}
            className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0
              ${active
                ? tab.id === 'results'
                  ? 'border-accent text-accent-ink'
                  : 'border-brand-600 text-brand-600'
                : 'border-transparent text-muted-2 hover:text-ink hover:border-line'
              }`}
          >
            {tab.label}
            {tab.id === 'classify' && unmappedCount > 0 && (
              <span className="ml-1.5 font-mono bg-warn-bg text-warn text-[11px] font-semibold px-1.5 py-0.5 rounded-full">
                {unmappedCount}
              </span>
            )}
            {tab.id === 'results' && tradeCount > 0 && (
              <span className={`ml-1.5 font-mono text-[11px] font-semibold px-1.5 py-0.5 rounded-full ${
                active ? 'bg-accent-50 text-accent-ink' : 'bg-info-bg text-info'
              }`}>
                {tradeCount}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}

/** Context bar (46px): the tab title and status caption, the household value, the
 *  autosave time and the sync badge. */
export function ContextBar({ title, status, value, savedAt, syncBadge }: {
  title: string;
  status: { text: string; warn: boolean };
  /** Formatted household value, or null to hide it. */
  value: string | null;
  /** Formatted autosave time with its tooltip, or null to hide it. */
  savedAt: { label: string; title: string } | null;
  syncBadge: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-5 md:px-6 h-[46px] bg-white border-b border-line flex-none">
      <span className="flex items-baseline gap-2.5 min-w-0">
        <span className="text-[15px] font-semibold tracking-tight text-brand-ink truncate">{title}</span>
        <span className={`font-mono text-[10px] tracking-[.12em] uppercase truncate ${status.warn ? 'text-warn' : 'text-muted-3'}`}>
          {status.text}
        </span>
      </span>
      <span className="flex items-center gap-3.5 flex-none">
        {value !== null && (
          <span className="font-mono text-[13px] font-medium text-brand-ink tabular-nums">
            {value}
          </span>
        )}
        {savedAt && (
          <span
            // Hidden on phones: the title and status need the room (#452).
            className="hidden sm:inline-flex items-center gap-1.5 font-mono text-[11px] text-muted-2 tabular-nums"
            title={savedAt.title}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-ok flex-none" />
            Saved {savedAt.label}
          </span>
        )}
        {syncBadge}
      </span>
    </div>
  );
}

/** App footer: privacy note, feedback link, Report a problem (§5.9), disclaimer
 *  and build version. */
export function AppFooter({ onReportProblem }: { onReportProblem?: () => void }) {
  return (
    <footer className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-5 md:px-6 py-2.5 border-t border-line bg-white font-mono text-[10.5px] text-muted-3 flex-none">
      <span>© {new Date().getFullYear()} Drift · <FooterPrivacyNote /></span>
      <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {onReportProblem && (
          <button
            type="button"
            onClick={onReportProblem}
            className="min-h-[44px] md:min-h-0 underline underline-offset-2 hover:text-muted-1"
          >
            Report a problem
          </button>
        )}
        <a
          href={FEEDBACK_FORM_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="tap underline underline-offset-2 hover:text-muted-1"
        >
          Share feedback
        </a>
        <span>Not investment advice</span>
        {/* The last release, how many commits past it, and the commit; "dev" on
            anything but production (#200, #440: build/buildVersion.ts). */}
        <span title="The version and commit this page was built from" data-build-version>{__BUILD_VERSION__}</span>
      </span>
    </footer>
  );
}
