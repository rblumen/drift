// src/ui/shell/AppBanners.tsx — the banner strip under the context bar (#329,
// moved out of App.tsx unchanged). Order: beta, demo, restored, out of date,
// unreadable save, load error. All state and its persistence stay in App.tsx;
// this only renders and calls back.
import { IconX } from '../icons';
import { FEEDBACK_FORM_URL } from '../site';

interface Props {
  betaBannerDismissed: boolean;
  onDismissBeta: () => void;
  isDemoMode: boolean;
  onExitDemo: () => void;
  /** Unix ms of the backup the portfolio was restored from, or null. */
  restoredFromBackup: number | null;
  onDismissRestored: () => void;
  staleTab: boolean;
  onReload: () => void;
  onKeepThisTab: () => void;
  unreadableKept: boolean;
  onDownloadUnreadable: () => void;
  onDiscardUnreadable: () => void;
  loadError: string | null;
  onDismissLoadError: () => void;
}

export function AppBanners({
  betaBannerDismissed, onDismissBeta, isDemoMode, onExitDemo,
  restoredFromBackup, onDismissRestored, staleTab, onReload, onKeepThisTab,
  unreadableKept, onDownloadUnreadable, onDiscardUnreadable, loadError, onDismissLoadError,
}: Props) {
  return (
    <>
      {/* Beta banner — dismissible + remembered via a plain localStorage flag,
          separate from the AppState schema, so it stays gone once dismissed. */}
      {!betaBannerDismissed && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 flex-wrap min-w-0">
            <span className="font-semibold tracking-[0.1em] text-accent shrink-0">BETA</span>
            <span>
              Drift is in early beta — {' '}
              <a
                href={FEEDBACK_FORM_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-info underline underline-offset-2 hover:text-brand-ink"
              >
                share your feedback
              </a>
              , it helps a lot.
            </span>
          </span>
          <button
            onClick={onDismissBeta}
            aria-label="Dismiss beta banner"
            className="tap text-muted-3 hover:text-ink flex-shrink-0"
          >
            <IconX size={11} />
          </button>
        </div>
      )}

      {/* Demo mode banner — neutral strip, info tag (#194 kit: the bold
          tracking tag carries the semantic color, not a tinted box). */}
      {isDemoMode && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 min-w-0">
            <span className="font-semibold tracking-[0.1em] text-info shrink-0">DEMO</span>
            <span>Synthetic 5-account sample portfolio. Your saved data is untouched.</span>
          </span>
          <div className="ml-3 flex items-center gap-3 flex-shrink-0">
            <button
              onClick={onExitDemo}
              className="tap font-semibold underline underline-offset-2 text-info hover:text-brand-ink"
            >
              Exit demo
            </button>
            <button
              onClick={onExitDemo}
              aria-label="Exit demo and restore your saved portfolio"
              // Same action as "Exit demo"; hidden on phones so the two touch targets don't overlap.
              className="hidden sm:inline-flex text-muted-3 hover:text-ink"
            >
              <IconX size={11} />
            </button>
          </div>
        </div>
      )}

      {/* Restored-from-backup banner — neutral strip, warn tag; the "recent
          changes may be missing" caution keeps the warn tone. */}
      {restoredFromBackup !== null && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 min-w-0">
            <span className="font-semibold tracking-[0.1em] text-warn shrink-0">RESTORED</span>
            <span>
              Last save couldn't be read — restored from a backup taken{' '}
              {new Date(restoredFromBackup).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
              {', '}
              {new Date(restoredFromBackup).toLocaleDateString([], { month: 'short', day: 'numeric' })}.
              {' '}<span className="text-warn">Recent changes may be missing.</span> Save a copy to preserve what's here.
            </span>
          </span>
          <button
            onClick={onDismissRestored}
            aria-label="Dismiss"
            className="tap text-muted-3 hover:text-ink flex-shrink-0"
          >
            <IconX size={11} />
          </button>
        </div>
      )}

      {/* Another tab saved — this tab's autosave is paused (#332). */}
      {staleTab && !isDemoMode && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 min-w-0">
            <span className="font-semibold tracking-[0.1em] text-warn shrink-0">OUT OF DATE</span>
            <span>
              Drift was changed in another tab, so this tab has stopped saving to avoid overwriting it.
              Reload to pick up the newer version, or keep this tab's version to replace it.
            </span>
          </span>
          <span className="flex items-center gap-3 shrink-0">
            <button onClick={onReload} className="tap text-ink underline">Reload</button>
            <button onClick={onKeepThisTab} className="tap text-muted-1 underline">Keep this tab's</button>
          </span>
        </div>
      )}

      {/* Unreadable save kept aside (#323). */}
      {unreadableKept && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 min-w-0">
            <span className="font-semibold tracking-[0.1em] text-warn shrink-0">UNREADABLE SAVE</span>
            <span>
              Your last save couldn't be read (it may be from a newer version of Drift). A copy is kept in this browser
              so it isn't lost when new changes save. Download it to keep it.
            </span>
          </span>
          <span className="flex items-center gap-3 shrink-0">
            <button onClick={onDownloadUnreadable} className="tap text-ink underline">Download copy</button>
            <button onClick={onDiscardUnreadable} className="tap text-muted-1 underline">Discard</button>
          </span>
        </div>
      )}

      {/* Load error — neutral strip, danger tag. */}
      {loadError && (
        <div className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1">
          <span className="flex items-center gap-2.5 min-w-0">
            <span className="font-semibold tracking-[0.1em] text-danger shrink-0">ERROR</span>
            <span>{loadError}</span>
          </span>
          <button onClick={onDismissLoadError} aria-label="Dismiss" className="tap text-muted-3 hover:text-ink flex-shrink-0"><IconX size={11} /></button>
        </div>
      )}
    </>
  );
}
