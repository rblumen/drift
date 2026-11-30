// Sync status in the context bar (signed-in mode only, spec §5.4): "Synced",
// "Syncing…", or "Not synced" until queued saves succeed, plus "Last edited by
// <name>, <time>". Renders nothing in guest mode.

import type { PortfolioSync } from '../../sync/usePortfolioSync';
import type { LastEdited, SyncSnapshot } from '../../sync/remoteStore';

export function formatEditedAt(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

export function lastEditedText(edited: LastEdited | null, now?: Date): string | null {
  if (!edited) return null;
  const when = formatEditedAt(edited.at, now);
  const who = edited.byMe ? 'you' : (edited.name ?? 'a household member');
  return when ? `Last edited by ${who}, ${when}` : `Last edited by ${who}`;
}

type Tone = 'ok' | 'busy' | 'warn';

export function badgeFor(snap: SyncSnapshot): { label: string; tone: Tone; detail: string } {
  switch (snap.status) {
    case 'starting':
      return { label: 'Connecting…', tone: 'busy', detail: 'Loading your synced portfolio.' };
    case 'synced':
      return { label: 'Synced', tone: 'ok', detail: 'Saved to your account.' };
    case 'pending':
    case 'saving':
      return { label: 'Syncing…', tone: 'busy', detail: 'Saving your changes to your account.' };
    case 'offline':
      return {
        label: 'Not synced', tone: 'warn',
        detail: "Can't reach Drift right now. Your changes are saved in this browser and will sync when you're back online. Click to retry.",
      };
    case 'error':
      return {
        label: 'Not synced', tone: 'warn',
        detail: snap.errorCode === 'forbidden'
          ? "Your changes are saved in this browser, but you can't edit this portfolio."
          : 'Your changes are saved in this browser but could not be synced. Click to retry.',
      };
    case 'choice':
      return { label: 'Not synced', tone: 'warn', detail: 'Waiting for your choice.' };
  }
}

const DOT: Record<Tone, string> = { ok: 'bg-ok', busy: 'bg-muted-3', warn: 'bg-warn' };

export function SyncStatusBadge({ sync }: { sync: PortfolioSync }) {
  const snap = sync.snapshot;
  if (!sync.active || !snap) return null;
  const badge = badgeFor(snap);
  const edited = lastEditedText(snap.lastEdited);
  const title = edited ? `${badge.detail} ${edited}.` : badge.detail;
  const canRetry = snap.status === 'offline' || snap.status === 'error';
  return (
    <span className="inline-flex items-center gap-2 font-mono text-[11px] text-muted-2 tabular-nums min-w-0">
      <button
        type="button"
        onClick={canRetry ? sync.retry : undefined}
        disabled={!canRetry}
        title={title}
        aria-label={`${badge.label}. ${title}`}
        className={`inline-flex items-center gap-1.5 bg-transparent border-0 p-0 disabled:cursor-default ${badge.tone === 'warn' ? 'text-warn' : ''}`}
        data-testid="sync-status"
      >
        <span className={`w-1.5 h-1.5 rounded-full flex-none ${DOT[badge.tone]}`} />
        {badge.label}
      </button>
      {edited && <span className="hidden lg:inline truncate" data-testid="sync-last-edited">{edited}</span>}
    </span>
  );
}
