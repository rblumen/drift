// Shown while the portfolio's linked accounts aren't loaded (signed-in mode):
// totals miss them, and Results is withheld.

import { btnPrimaryCompact } from '../buttons';
import type { LinkedState } from '../../sync/useLinkedData';

export function LinkedNotice({ linked }: { linked: LinkedState }) {
  if (!linked.withheld) return null;
  const loading = linked.status === 'loading';
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-3 px-6 py-1.5 border-b border-line-2 bg-paper font-mono text-[11px] text-muted-1"
    >
      <span className="flex items-center gap-2.5 min-w-0">
        <span className={`font-semibold tracking-[0.1em] shrink-0 ${loading ? 'text-info' : 'text-warn'}`}>LINKED</span>
        <span>
          {loading
            ? 'Loading linked accounts…'
            : linked.status === 'error'
              ? "Couldn't load linked accounts. Totals may not include them, and Results is paused."
              : "Linked accounts aren't loaded. Connect or sign in to load them. Totals may not include them, and Results is paused."}
        </span>
      </span>
      {linked.status === 'error' && (
        <button type="button" className={btnPrimaryCompact} onClick={() => { void linked.refresh(); }}>Try again</button>
      )}
    </div>
  );
}
