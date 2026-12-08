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

// Ordered: the first match wins. Matched against the cleaned, lower-case name.
const EMPLOYER_PLAN = /\b(401\s*\(?k\)?|403\s*\(?b\)?|457\s*\(?b\)?|tsp|thrift savings)/;
const TYPE_PATTERNS: [RegExp, AccountType][] = [
  [EMPLOYER_PLAN, 'FOUR_OH_ONE_K'],
  [/\b(hsa|health savings)\b/, 'HSA'],
  // "529" alone is too often the tail of an account number: it needs a word beside it.
  [/\b529\s+(plan|college|education|savings)\b|\b(college|education)\s+savings\b/, 'FIVE_TWENTY_NINE'],
  [/\broth\b/, 'ROTH_IRA'],
  [/\b(rollover|individual retirement|(traditional|contributory|sep|simple|inherited|beneficiary)\s+ira)\b/, 'TRADITIONAL_IRA'],
  [/\b(brokerage|individual|joint|taxable|tod|trust)\b/, 'TAXABLE'],
];

// A masked account number a broker appends to the name: "...529", "XXXX1234",
// "****1234", "-####", "(1234)". Left in, its digits read as an account type.
const MASKED_NUMBER = /(\.{2,}|…|[x*#•]{2,})[\s-]*\d*|\(\s*\d+\s*\)|[\s_-]\d{3,}\s*$/gi;

/**
 * A guess at the account type from the name a broker file gives the account
 * ("Fidelity Roth IRA", "Roth_Contributory_IRA", "Individual - TOD"). Null when
 * the name says nothing certain; the caller must then ask. The type decides tax
 * placement, so a wrong guess is worse than none: anything ambiguous is null.
 */
export function suggestAccountType(name: string | null | undefined): AccountType | null {
  const raw = (name ?? '').replace(MASKED_NUMBER, ' ');
  const text = raw.toLowerCase().replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();
  // A Roth account inside an employer plan has no type of its own here, and the
  // 401(k) type is treated as tax-deferred: guessing either way would be wrong.
  if (/\broth\b/.test(text) && EMPLOYER_PLAN.test(text)) return null;
  // "Non-Roth after tax" is not a Roth; a Coverdell is not a 529.
  if (/\bnon roth\b|\bcoverdell\b|\besa\b/.test(text)) return null;
  for (const [pattern, type] of TYPE_PATTERNS) {
    if (pattern.test(text)) return type;
  }
  // A bare "IRA" counts only in capitals: "Ira" is also a first name.
  if (/\bIRA\b/.test(raw.replace(/[_\-.]+/g, ' '))) return 'TRADITIONAL_IRA';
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
