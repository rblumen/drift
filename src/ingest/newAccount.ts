// src/ingest/newAccount.ts — accounts created from an import (issue #354).
//
// A broker file usually names its accounts, so the import step can offer to
// create them. Everything here is a suggestion the user sees and can change
// before anything is saved; the account type in particular is never set
// silently, because it drives tax placement.
import type { Account, AccountType, AssetClass } from '../engine/types';

/** Institutions offered in account forms. Import formats map onto these. */
export const INSTITUTIONS = [
  'Schwab', 'Fidelity', 'Empower', 'Vanguard', 'E*TRADE', 'Merrill Edge', 'Other',
] as const;

const FORMAT_INSTITUTION: Record<string, string> = {
  schwab: 'Schwab',
  fidelity: 'Fidelity',
  empower: 'Empower',
  vanguard: 'Vanguard',
  etrade: 'E*TRADE',
  merrill: 'Merrill Edge',
};

/** The institution an import format's accounts belong to. */
export function institutionForFormat(format: string): string {
  return FORMAT_INSTITUTION[format] ?? 'Other';
}

/** Asset classes the engine can place (US_TOTAL_MARKET is always redistributed). */
export const PLACEABLE_CLASSES: AssetClass[] = [
  'US_LARGE_CAP', 'US_MID_CAP', 'US_SMALL_CAP',
  'DEVELOPED_INTL', 'EMERGING_INTL',
  'FIXED_INCOME', 'ALTERNATIVES', 'CASH',
];

/** What a new 401(k) may hold by default: a fixed fund menu rarely has alternatives. */
export function defaultAllowedClasses(type: AccountType): AssetClass[] | undefined {
  return type === 'FOUR_OH_ONE_K' ? PLACEABLE_CLASSES.filter(c => c !== 'ALTERNATIVES') : undefined;
}

// Ordered: the first match wins.
const TYPE_PATTERNS: [RegExp, AccountType][] = [
  [/\b(401\s*\(?k\)?|403\s*\(?b\)?|457\s*\(?b\)?|tsp|thrift savings)/, 'FOUR_OH_ONE_K'],
  [/\b(hsa|health savings)\b/, 'HSA'],
  [/\b(529|college savings|education savings)\b/, 'FIVE_TWENTY_NINE'],
  [/\broth\b/, 'ROTH_IRA'],
  [/\b(ira|rollover)\b/, 'TRADITIONAL_IRA'],
  [/\b(brokerage|individual|joint|taxable|tod|trust)\b/, 'TAXABLE'],
];

/**
 * A guess at the account type from the name a broker file gives the account
 * ("Fidelity Roth IRA", "Roth_Contributory_IRA", "Individual - TOD"). Null when
 * the name says nothing useful; the caller must then ask.
 */
export function suggestAccountType(name: string | null | undefined): AccountType | null {
  const text = (name ?? '').toLowerCase().replace(/[_\-.]+/g, ' ');
  // A Roth account inside an employer plan has no type of its own here, and the
  // 401(k) type is treated as tax-deferred: guessing either way would be wrong.
  if (/\broth\b/.test(text) && TYPE_PATTERNS[0][0].test(text)) return null;
  for (const [pattern, type] of TYPE_PATTERNS) {
    if (pattern.test(text)) return type;
  }
  return null;
}

/** A new account with the same type-derived defaults as the Accounts form. */
export function buildNewAccount(a: { id: string; name: string; institution: string; type: AccountType }): Account {
  const allowed = defaultAllowedClasses(a.type);
  return {
    id: a.id,
    name: a.name.trim(),
    institution: a.institution,
    type: a.type,
    ...(allowed ? { allowedAssetClasses: allowed } : {}),
  };
}
