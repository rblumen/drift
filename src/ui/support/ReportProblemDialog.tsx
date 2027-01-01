// "Report a problem" (spec-account-linking §5.9), in both modes. Mobile-first
// (§5.10): full-width controls, 44px targets, the preview scrolls in its own box.
//
// The user writes what happened and sees the whole report before it goes
// anywhere: build and browser, current tab, recent errors (scrubbed of values),
// failed API calls with their references, and (signed in) recent sync runs.
// "Include my portfolio data" is unchecked by default; ticked, it adds the
// portfolio as shown, with account and people names replaced.
//
// Signed in: Send stores it on Drift's servers (POST /api/v1/support/reports).
// Guest mode sends nothing: Download saves the same report as a file, which the
// user can email to support@ if they choose.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AppState } from '../../ingest/schema';
import { btnGhost, btnPrimary } from '../buttons';
import { Modal } from '../Modal';
import { buildReport, reportFileName, type SyncRunSummary } from '../../support/report';
import { withErrorRef } from '../../support/diagnostics';
import { getSupabase } from '../../sync/supabaseClient';
import { fetchRecentSyncRuns, submitReport } from '../../sync/supportApi';

export const SUPPORT_EMAIL = 'support@bayleaflabs.com';

/** Network and file actions. Tests replace them. */
export const reportDeps = {
  syncRuns: async (userId: string): Promise<SyncRunSummary[]> => fetchRecentSyncRuns(await getSupabase(), userId),
  submit: async (body: Parameters<typeof submitReport>[1]): Promise<number> => submitReport(await getSupabase(), body),
  download: (name: string, text: string) => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  },
};

interface Props {
  open: boolean;
  onClose: () => void;
  /** The signed-in user, or null in guest mode (nothing is sent). */
  userId: string | null;
  /** The current tab, e.g. 'results'. */
  tab: string;
  /** The portfolio as shown, for the optional snapshot; null when there is none. */
  portfolio: () => AppState | null;
}

const big = 'min-h-[44px] w-full justify-center sm:w-auto';

export function ReportProblemDialog({ open, onClose, userId, tab, portfolio }: Props) {
  const [description, setDescription] = useState('');
  const [include, setInclude] = useState(false);
  const [runs, setRuns] = useState<SyncRunSummary[]>([]);
  const [phase, setPhase] = useState<'editing' | 'sending' | 'sent'>('editing');
  const [sentId, setSentId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const ids = { title: useId(), desc: useId(), include: useId() };
  const signedIn = userId !== null;

  useEffect(() => {
    if (!open) return;
    setPhase('editing');
    setError(null);
    setSentId(null);
    if (!signedIn) { setRuns([]); return; }
    let cancelled = false;
    reportDeps.syncRuns(userId).then(r => { if (!cancelled) setRuns(r); }, () => { if (!cancelled) setRuns([]); });
    return () => { cancelled = true; };
  }, [open, signedIn, userId]);

  const report = useMemo(
    () => (open ? buildReport({ description, tab, syncRuns: runs, snapshot: include ? portfolio() : null }) : null),
    [open, description, tab, runs, include, portfolio],
  );
  const preview = useMemo(() => {
    if (!report) return '';
    const { snapshot, ...rest } = report;
    return JSON.stringify({
      ...rest,
      snapshot: snapshot
        ? `${snapshot.accounts.length} accounts and ${snapshot.positions.length} positions, names replaced (amounts and tickers kept)`
        : 'not included',
    }, null, 2);
  }, [report]);

  if (!open || !report) return null;

  const hasPortfolio = portfolio() !== null;

  async function send() {
    if (!report) return;
    setPhase('sending');
    setError(null);
    try {
      setSentId(await reportDeps.submit(report));
      setPhase('sent');
      setDescription('');
      setInclude(false);
    } catch (err) {
      setPhase('editing');
      setError(withErrorRef(`Your report wasn't sent. Try again, or email ${SUPPORT_EMAIL}.`, err));
    }
  }

  function download() {
    if (!report) return;
    reportDeps.download(reportFileName(), JSON.stringify(report, null, 2));
  }

  if (phase === 'sent') {
    return (
      <Modal
        titleId={ids.title}
        title="Report sent"
        onClose={onClose}
        actions={<button className={`${btnPrimary} ${big}`} onClick={onClose}>Done</button>}
      >
        <p role="status">
          Thanks. Your report is #{sentId}. If we need more, we'll email the address you sign in with.
        </p>
      </Modal>
    );
  }

  return (
    <Modal
      titleId={ids.title}
      title="Report a problem"
      onClose={onClose}
      initialFocus={textRef}
      cardClassName="max-w-lg"
      actions={
        <>
          <button className={`${btnGhost} ${big}`} onClick={onClose}>Cancel</button>
          {signedIn ? (
            <button className={`${btnPrimary} ${big}`} onClick={() => void send()} disabled={phase === 'sending' || report.description === ''}>
              {phase === 'sending' ? 'Sending…' : 'Send report'}
            </button>
          ) : (
            <button className={`${btnPrimary} ${big}`} onClick={download} disabled={report.description === ''}>
              Download report
            </button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <label htmlFor={ids.desc} className="mb-1.5 block text-[14px] font-medium text-ink">What happened?</label>
          <textarea
            id={ids.desc}
            ref={textRef}
            rows={4}
            maxLength={4000}
            value={description}
            onChange={e => setDescription(e.target.value)}
            className="block w-full rounded-lg border border-line bg-white px-3 py-2 text-[16px] text-ink focus:border-brand-400 focus:outline-none"
          />
        </div>

        {hasPortfolio && (
          <label htmlFor={ids.include} className="flex min-h-[44px] items-start gap-3 text-[14px]">
            <input
              id={ids.include}
              type="checkbox"
              className="mt-1 h-5 w-5 flex-none"
              checked={include}
              onChange={e => setInclude(e.target.checked)}
            />
            <span>
              Include my portfolio data so you can reproduce the problem. Account and people names are
              replaced with "Account 1", "Person 1" and so on; amounts and tickers are kept.
            </span>
          </label>
        )}

        <div>
          <p className="mb-1.5 text-[14px] font-medium text-ink">
            {signedIn ? 'This is what will be sent:' : 'This is what the file will contain:'}
          </p>
          <pre
            className="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-tint px-3 py-2 font-mono text-[11px] text-ink"
            tabIndex={0}
            aria-label="Report contents"
          >
            {preview}
          </pre>
        </div>

        <p className="text-[13px] text-muted-1">
          {signedIn
            ? "It's stored on Drift's servers for the maintainer to read, and deleted 30 days after it's closed, or when you ask."
            : `Guest mode sends nothing. To send it, attach the file to an email to ${SUPPORT_EMAIL}.`}
        </p>
        {error && <p role="alert" className="text-[14px] text-danger">{error}</p>}
      </div>
    </Modal>
  );
}
