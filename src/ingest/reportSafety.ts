// src/ingest/reportSafety.ts — making a problem report safe to send
// (spec-account-linking §5.9). Pure, and shared by the browser (before the user
// sees the report) and the server (before storing it), so the stored copy never
// depends on the client having done it. In src/ingest/ because server code may
// import only src/engine/ and src/ingest/ (CLAUDE.md).
//
// anonymizeSnapshot: account names become "Account 1…" and people "Person 1…".
// Account IDs become "account-1…" everywhere they appear (positions, placement
// targets, linked overrides), since an imported account's ID can be derived
// from its number. Masks and household names aren't part of AppState, so there
// is nothing more to drop. Amounts, tickers and settings stay: results depend on
// them, and the snapshot must reproduce the problem when loaded with ↑ Load.
//
// scrubMessage / scrubStack: "no values" in error text. Quoted text, numbers,
// amounts, ticker-shaped words, emails and IDs are removed from messages; stacks keep frame lines.

import type { AppState } from './schema.js';

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function anonymizeSnapshot(state: AppState): AppState {
  const ids = state.accounts.map((a, i) => [a.id, `account-${i + 1}`] as const);
  let json = JSON.stringify({
    ...state,
    accounts: state.accounts.map((a, i) => ({ ...a, name: `Account ${i + 1}` })),
    people: (state.people ?? []).map((p, i) => ({ ...p, name: `Person ${i + 1}` })),
  });
  // Longest first, so an ID that prefixes another can't break it.
  for (const [from, to] of [...ids].sort((a, b) => b[0].length - a[0].length)) {
    const quoted = escape(JSON.stringify(from).slice(1, -1));
    // "id", "account:id" (placement targets), and "id:..." (linked override keys).
    json = json
      .replace(new RegExp(`"${quoted}"`, 'g'), `"${to}"`)
      .replace(new RegExp(`"account:${quoted}"`, 'g'), `"account:${to}"`)
      .replace(new RegExp(`"${quoted}:`, 'g'), `"${to}:`);
  }
  return JSON.parse(json) as AppState;
}

const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Removes values from an error message: quoted text, numbers, emails, IDs. */
export function scrubMessage(message: string): string {
  return message
    .replace(/(["'`]).*?\1/g, '"…"')
    .replace(/\S+@\S+/g, '<email>')
    .replace(UUID_ANY, '<id>')
    .replace(/[$€£]?\d[\d,.]*%?/g, '#')
    // Ticker-shaped words (VTI, BRK.B): a symbol is a value too.
    .replace(/\b[A-Z]{1,5}(?:\.[A-Z])?\b/g, '<sym>')
    .slice(0, 300);
}

/** Keeps a stack's frame lines (where the error happened), scrubbed of query strings. */
export function scrubStack(stack: string | undefined | null): string | null {
  if (!stack) return null;
  const frames = stack.split('\n').map(l => l.trim()).filter(l => /^at |@/.test(l)).slice(0, 15);
  if (frames.length === 0) return null;
  return frames.map(f => f.replace(/\?[^\s:)]*/g, '').replace(UUID_ANY, '<id>')).join('\n').slice(0, 2000);
}

