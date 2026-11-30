// The sync choices a signed-in user has to make (spec-account-linking §5.3,
// §5.4): the first-sign-in upload offer, "this browser has a different
// portfolio", and "<Name> updated this portfolio" with a per-section pick.
// Each needs an answer, so there's no Escape or backdrop dismiss.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { btnGhost, btnPrimary } from '../buttons';
import { SECTION_LABELS, summarizeSection, type MergeSection, type MergeSide } from '../../sync/merge';
import type { PortfolioSync } from '../../sync/usePortfolioSync';
import type { SyncPrompt } from '../../sync/remoteStore';
import { formatEditedAt } from './SyncStatusBadge';

function SyncModal({ title, children, actions }: { title: string; children: ReactNode; actions: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('input, button:not([disabled])')?.focus();
  }, []);
  return (
    <>
      <div aria-hidden="true" className="fixed inset-0 z-40 bg-[rgba(17,22,29,0.34)]" />
      <div className="fixed inset-0 z-50 flex items-center justify-center px-4">
        <div
          ref={ref}
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="sync-dialog-title"
          className="w-full max-w-md max-h-[90vh] overflow-y-auto bg-white rounded-[14px] shadow-[0_16px_40px_-16px_rgba(8,40,85,0.25)]"
        >
          <div className="px-5 pt-[18px] pb-1.5">
            <h2 id="sync-dialog-title" className="font-semibold text-[15px] tracking-[-0.01em] text-brand-ink">
              {title}
            </h2>
            <div className="text-[13px] text-muted-1 leading-[1.55] mt-1.5">{children}</div>
          </div>
          <div className="flex flex-wrap justify-end gap-2 px-5 pb-4 pt-3.5">{actions}</div>
        </div>
      </div>
    </>
  );
}

function UploadDialog({ sync }: { sync: PortfolioSync }) {
  const [busy, setBusy] = useState(false);
  const failed = sync.snapshot?.errorCode != null;
  const choose = (c: 'upload' | 'empty') => {
    setBusy(true);
    void sync.chooseUpload(c).finally(() => setBusy(false));
  };
  return (
    <SyncModal
      title="Upload this browser's portfolio?"
      actions={
        <>
          <button className={btnGhost} disabled={busy} onClick={() => choose('empty')}>Start empty</button>
          <button className={btnPrimary} disabled={busy} onClick={() => choose('upload')}>Upload</button>
        </>
      }
    >
      <p>
        Your account doesn't have a portfolio yet. Upload the one in this browser to use it on your
        other devices. It's stored with your account on Drift's servers.
      </p>
      <p className="mt-2">If you start empty, this browser's portfolio is kept as a backup here.</p>
      {failed && !busy && (
        <p className="mt-2 text-warn" role="status">That didn't go through. Check your connection and try again.</p>
      )}
    </SyncModal>
  );
}

function ReplaceDialog({ sync, prompt }: { sync: PortfolioSync; prompt: Extract<SyncPrompt, { kind: 'replace' }> }) {
  const when = prompt.editedAt ? formatEditedAt(prompt.editedAt) : '';
  const by = prompt.editor ? ` by ${prompt.editor}` : '';
  return (
    <SyncModal
      title="This browser has a different portfolio"
      actions={
        <>
          <button className={btnGhost} onClick={() => sync.chooseReplace('local')}>Replace with this browser's</button>
          <button className={btnPrimary} onClick={() => sync.chooseReplace('remote')}>Use my synced portfolio</button>
        </>
      }
    >
      <p>
        Your account already has a portfolio{when ? `, last edited${by} ${when}` : ''}. Use it on this
        device, or replace it with the one in this browser?
      </p>
      <p className="mt-2">Either way, the version you don't keep is saved as a backup in this browser.</p>
    </SyncModal>
  );
}

function ConflictDialog({ sync, prompt }: { sync: PortfolioSync; prompt: Extract<SyncPrompt, { kind: 'conflict' }> }) {
  const [choices, setChoices] = useState<Partial<Record<MergeSection, MergeSide>>>({});
  const other = prompt.editor ?? 'Your other device';
  const title = prompt.editor ? `${prompt.editor} updated this portfolio` : 'You updated this portfolio on another device';
  const ready = prompt.sections.every(s => choices[s] !== undefined);
  return (
    <SyncModal
      title={title}
      actions={
        <button className={btnPrimary} disabled={!ready} onClick={() => sync.resolveConflict(choices)}>
          Keep these versions
        </button>
      }
    >
      <p>
        You both changed the same parts of this portfolio. Choose which version to keep for each one.
        Your other changes have been combined.
      </p>
      <div className="mt-3 flex flex-col gap-3">
        {prompt.sections.map(section => (
          <fieldset key={section} className="border border-line rounded-lg px-3 py-2.5" data-testid={`conflict-${section}`}>
            <legend className="px-1 text-[12px] font-semibold text-ink">{SECTION_LABELS[section]}</legend>
            {(['local', 'remote'] as const).map(side => (
              <label key={side} className="flex items-start gap-2 py-1 cursor-pointer">
                <input
                  type="radio"
                  name={`sync-${section}`}
                  value={side}
                  checked={choices[section] === side}
                  onChange={() => setChoices(c => ({ ...c, [section]: side }))}
                  className="mt-[3px]"
                />
                <span>
                  <span className="text-ink">{side === 'local' ? 'Yours, on this device' : `${other}'s version`}</span>
                  <span className="block text-[12px] text-muted-2">
                    {summarizeSection(section, side === 'local' ? prompt.local : prompt.remote)}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
        ))}
      </div>
      <p className="mt-3 text-[12px] text-muted-2">The version you don't keep is saved as a backup in this browser.</p>
    </SyncModal>
  );
}

export function SyncDialogs({ sync }: { sync: PortfolioSync }) {
  const prompt = sync.snapshot?.prompt;
  if (!sync.active || !prompt) return null;
  if (prompt.kind === 'upload') return <UploadDialog sync={sync} />;
  if (prompt.kind === 'replace') return <ReplaceDialog sync={sync} prompt={prompt} />;
  // Keyed so a new conflict starts with no choices made.
  return <ConflictDialog key={prompt.sections.join(',')} sync={sync} prompt={prompt} />;
}
