// Fidelity positions-CSV adapter.
//
// How to export: Accounts & Trade → Portfolio → Download (CSV).
// The exported file begins directly with the column header on line 1 — no
// metadata preamble — followed by one row per position across ALL accounts
// visible in the current view (Account Number + Account Name columns identify
// each account).
//
// parseFidelityMultiCsv(text) groups rows by Account Number and returns the
// discovered accounts so the caller can map each group to an app account ID
// before committing positions. A single-account file yields one account.
//
// Column names confirmed against the 2026-05 Fidelity export format.

import Papa from 'papaparse';
import { normalizeNewlines, parseCsvMultiByAccount } from '../csv';
import type { MultiAccountResult } from '../csv';

// ── Footer stripping ──────────────────────────────────────────────────────────

/**
 * Fidelity exports append a multi-paragraph legal disclaimer (one quoted cell
 * per line, separated by blank lines) after the last data row. Rather than
 * cutting at the first blank line — which silently dropped every row after a
 * blank line inside the data (#305) — keep the header and every data-shaped
 * line: one with a value in the Current Value column. Blank lines and the
 * disclaimer's prose lines go, wherever they sit, so no data row is ever cut
 * and no prose line can turn into a bogus "account" in the multi-account path.
 *
 * Fidelity rows never span lines (no quoted newlines), so this works line by
 * line. If the header has no Current Value column the file isn't a usable
 * Fidelity export; then any line with two or more non-empty cells counts as
 * data, so nothing that might be a row is dropped.
 *
 * This function also normalises line endings, so callers don't need to.
 */
function stripFooter(text: string): string {
  const normalised = normalizeNewlines(text);
  const lines = normalised.split('\n');
  const cells = (line: string): string[] =>
    line.trim() === '' ? [] : (Papa.parse<string[]>(line).data[0] ?? []);

  const valueCol = cells(lines[0] ?? '').findIndex(h => h.trim() === COL.marketValue);
  const isDataRow = (line: string): boolean => {
    const c = cells(line);
    return valueCol >= 0
      ? (c[valueCol] ?? '').trim() !== ''
      : c.filter(v => v.trim() !== '').length >= 2;
  };

  // The header always stays.
  return [lines[0] ?? '', ...lines.slice(1).filter(isDataRow)].join('\n');
}

// ── Column name constants ─────────────────────────────────────────────────────

const COL = {
  accountNumber: 'Account Number',
  accountName:   'Account Name',
  ticker:        'Symbol',
  marketValue:   'Current Value',
  description:   'Description',
  price:         'Last Price',
  costBasis:     'Cost Basis Total',
} as const;

// ── Multi-account adapter ─────────────────────────────────────────────────────

// Fidelity reuses the shared multi-account shape. `positionsByNumber` keys are
// the raw Fidelity account numbers (e.g. "X12-345678"); each position's
// `accountId` is that number as a placeholder until the caller remaps it.
type FidelityMultiResult       = MultiAccountResult;

export function parseFidelityMultiCsv(csvText: string): FidelityMultiResult {
  return parseCsvMultiByAccount(csvText, {
    accountNumber: COL.accountNumber,
    accountName:   COL.accountName,
    ticker:        COL.ticker,
    marketValue:   COL.marketValue,
    description:   COL.description,
    price:         COL.price,
    costBasis:     COL.costBasis,
  }, { preprocess: stripFooter });
}
