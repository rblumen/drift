// "Copy summary for AI" (spec §5.7, #459): copies a plain-text Results summary to
// the clipboard. Nothing is sent anywhere; the user pastes it where they choose.
import { useState } from 'react';
import type { Account, RebalanceResult, ResolvedTrade } from '../engine/types';
import { buildAiSummary, copyText } from './aiSummary';
import { IconCheck, IconCopy } from './icons';

export const copyDeps = { copy: copyText, now: () => new Date() };

interface Props {
  result: RebalanceResult;
  accounts: Account[];
  resolvedTrades: ResolvedTrade[];
  freeCash: number;
  plannedWithdrawal: number;
}

export function CopyAiSummary({ result, accounts, resolvedTrades, freeCash, plannedWithdrawal }: Props) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [text, setText] = useState('');

  async function onCopy() {
    const summary = buildAiSummary(result, accounts, resolvedTrades, freeCash, plannedWithdrawal, copyDeps.now());
    setText(summary);
    setStatus((await copyDeps.copy(summary)) ? 'copied' : 'failed');
  }

  return (
    <div className="flex flex-col gap-1.5" data-ai-summary>
      <button type="button" onClick={onCopy}
        className="inline-flex items-center gap-1.5 self-start border border-line text-muted-1 text-[12.5px] font-medium px-3.5 py-1.5 min-h-[44px] md:min-h-0 rounded-lg hover:border-muted-2 transition-colors">
        {status === 'copied' ? <IconCheck size={14} /> : <IconCopy size={14} />}
        {status === 'copied' ? 'Copied' : 'Copy summary for AI'}
      </button>
      <p className="text-[11.5px] text-muted-3 leading-snug" role="status">
        {status === 'copied'
          ? 'Paste it into an AI assistant to ask about this plan.'
          : status === 'failed'
          ? 'Your browser blocked copying. Select the text below and copy it.'
          : 'Plain text with your targets, drift, trades, account names and tickers. Drift sends nothing; it goes only where you paste it.'}
      </p>
      {status === 'failed' && (
        <textarea readOnly value={text} rows={8} aria-label="Summary for AI"
          onFocus={e => e.currentTarget.select()}
          className="w-full font-mono text-[16px] md:text-[12px] border border-line rounded-lg p-2" />
      )}
    </div>
  );
}
