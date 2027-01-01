/**
 * aiSummary.ts — "Copy summary for AI" (spec §5.7, #459).
 *
 * A plain-text summary of the Results tab: allocation vs targets, drift, the
 * trade sheet and its notes. The user copies it to the clipboard and pastes it
 * wherever they choose. Drift itself sends nothing anywhere; this runs in the
 * browser in guest and signed-in modes alike.
 *
 * The notes reuse the trade report's flag text (exportReport.flagHtmlItems), so
 * the summary, Results and the report can't disagree.
 */

import type { Account, RebalanceResult, ResolvedTrade } from '../engine/types';
import { AC_LABEL, ACCT_TYPE_LABEL, fmtChoices, fmtPct, fmtUsd } from './fmt';
import { flagHtmlItems } from './exportReport';
import { localIsoDate } from './dates';

/** A signed percentage-point gap: "+2.0%", "−1.5%", "0.0%". */
function fmtDrift(n: number): string {
  const shown = fmtPct(Math.abs(n));
  if (shown === '0.0%') return shown;
  return (n > 0 ? '+' : '−') + shown;
}

/** An HTML flag fragment as plain text: list items become indented lines. */
export function htmlToText(html: string): string {
  return html
    .replace(/<li>/g, '\n  - ')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/(\S)[ \t]+/g, '$1 ')
    .trim();
}

function tradeLine(t: ResolvedTrade): string {
  const verb = t.deltaUsd >= 0 ? 'Buy' : 'Sell';
  const fund = t.ticker
    ?? (t.candidateTickers?.length ? fmtChoices(t.candidateTickers, t.candidateMode ?? 'any') : 'a fund of your choice');
  let line = `- ${verb} ${fmtUsd(Math.abs(t.deltaUsd))} of ${AC_LABEL[t.assetClass]} (${fund})`;
  if (t.mergedFrom?.length) {
    line += `, covering ${t.mergedFrom.map(m => `${AC_LABEL[m.assetClass]} ${fmtUsd(Math.abs(m.deltaUsd))}`).join(', ')}`;
  }
  return line;
}

export function buildAiSummary(
  result: RebalanceResult,
  accounts: Account[],
  resolvedTrades: ResolvedTrade[],
  freeCash: number,
  plannedWithdrawal: number,
  now: Date,
): string {
  const { householdValue, driftSummary, flags } = result;
  const lines: string[] = [];
  const push = (...l: string[]) => lines.push(...l);

  push(
    `Portfolio rebalance summary from Drift, ${localIsoDate(now)}`,
    'Drift is a rebalancing tool: it sets one target allocation for the whole household, then places each asset class in the account type that suits it for tax (by default, bonds in taxable accounts and stocks in tax-advantaged ones). Weights below are shares of the whole household. Amounts are US dollars.',
    '',
    `Household value: ${fmtUsd(householdValue)}`,
  );
  if (result.taxAdjusted) push('Weights are tax-adjusted: pre-tax account balances are counted after estimated tax.');
  if (freeCash > 0) push(`New cash to invest: ${fmtUsd(freeCash)}`);
  if (plannedWithdrawal > 0) push(`Planned withdrawal: ${fmtUsd(plannedWithdrawal)}`);

  push('', 'Allocation vs targets (current, target, drift, after the suggested trades)');
  for (const c of driftSummary.classes) {
    push(`- ${AC_LABEL[c.assetClass]}: ${fmtPct(c.current)} now, target ${fmtPct(c.target)}, drift ${fmtDrift(c.drift)}${c.outOfBand ? ' (out of band)' : ''}; after trades ${fmtPct(c.projected)}`);
  }
  push(
    `Largest drift: ${fmtPct(driftSummary.maxDrift)} now, ${fmtPct(driftSummary.maxProjectedDrift)} after trades. ` +
    (driftSummary.outOfBandCount === 0
      ? 'All classes are within their tolerance bands.'
      : (driftSummary.outOfBandCount === 1 ? '1 class is outside its tolerance band.' : `${driftSummary.outOfBandCount} classes are outside their tolerance bands.`)),
  );

  push('', `Suggested trades (${resolvedTrades.length})`);
  if (resolvedTrades.length === 0) push('None: the portfolio is within tolerance.');
  for (const a of accounts) {
    const own = resolvedTrades
      .filter(t => t.accountId === a.id)
      .sort((x, y) => Math.abs(y.deltaUsd) - Math.abs(x.deltaUsd));
    if (own.length === 0) continue;
    push(`${a.name} (${ACCT_TYPE_LABEL[a.type] ?? a.type}${a.locked ? ', locked' : ''})`, ...own.map(tradeLine));
  }

  const notes = flagHtmlItems(flags, accounts).map(htmlToText).filter(Boolean);
  if (notes.length) push('', 'Notes from Drift', ...notes.map(n => `- ${n}`));

  push('', 'This is a summary for discussion, not financial advice. Check each trade against your accounts before you place it.');
  return lines.join('\n') + '\n';
}

/** Copy text to the clipboard. Resolves false where the browser refuses. */
export async function copyText(text: string, nav: Pick<Navigator, 'clipboard'> | undefined = globalThis.navigator): Promise<boolean> {
  try {
    if (!nav?.clipboard?.writeText) return false;
    await nav.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
