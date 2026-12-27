// src/support/diagnostics.ts — what a problem report always carries
// (spec-account-linking §5.9): recent client errors and recent failed API
// calls, kept in memory only (never stored or sent on their own), plus the
// error reference shown with every API error.
//
// "No values": error messages are scrubbed of numbers, amounts and anything
// quoted before they are kept, since a message can echo what the user typed.
// Stacks keep only frames (function, file, line). Failed calls keep the route,
// status, fixed error code and request ID, never a body.
//
// No network and no Supabase import: guest mode loads this too.

import { scrubMessage, scrubStack } from '../ingest/reportSafety';

const MAX_ERRORS = 10;
const MAX_REQUESTS = 20;

export interface ClientErrorEntry { message: string; stack: string | null; at: string }
export interface FailedRequestEntry {
  /** The API path without IDs, e.g. `alerts/:id`. */
  path: string;
  status: number;
  code: string;
  /** The server's request ID (X-Request-Id), or null when the request never got a reply. */
  requestId: string | null;
  at: string;
}

const errors: ClientErrorEntry[] = [];
const requests: FailedRequestEntry[] = [];

/** API paths without IDs, so the report says what was called, not on what. */
export function pathLabel(path: string): string {
  return path
    .split('?')[0]
    .split('/')
    .map(seg => (/^[0-9a-f-]{8,}$/i.test(seg) || /\d/.test(seg) ? ':id' : seg))
    .join('/')
    .slice(0, 80);
}

export { scrubMessage, scrubStack };

export function recordClientError(err: unknown): void {
  const e = err instanceof Error ? err : null;
  const message = scrubMessage(e ? `${e.name}: ${e.message}` : typeof err === 'string' ? err : 'Non-error thrown');
  errors.push({ message, stack: scrubStack(e?.stack), at: new Date().toISOString() });
  if (errors.length > MAX_ERRORS) errors.shift();
}

export function recordFailedRequest(entry: Omit<FailedRequestEntry, 'at' | 'path'> & { path: string }): void {
  requests.push({ ...entry, path: pathLabel(entry.path), at: new Date().toISOString() });
  if (requests.length > MAX_REQUESTS) requests.shift();
}

export function recentClientErrors(): ClientErrorEntry[] { return errors.map(e => ({ ...e })); }
export function recentFailedRequests(): FailedRequestEntry[] { return requests.map(r => ({ ...r })); }

export function clearDiagnosticsForTests(): void {
  errors.length = 0;
  requests.length = 0;
}

let installed = false;
/** Keep uncaught errors and rejections for a later report. Once per page. */
export function installErrorCapture(target: Pick<Window, 'addEventListener'> = window): void {
  if (installed) return;
  installed = true;
  target.addEventListener('error', e => recordClientError((e as ErrorEvent).error ?? (e as ErrorEvent).message));
  target.addEventListener('unhandledrejection', e => recordClientError((e as PromiseRejectionEvent).reason));
}

// ─── Error references (§5.9) ────────────────────────────────────────────────

/** The short reference shown to users: the request ID's first 8 characters,
 *  which find the request in server logs and Sentry. */
export function shortRef(requestId: string | null | undefined): string | null {
  if (!requestId) return null;
  const m = /^[0-9a-f]{8}/i.exec(requestId);
  return m ? m[0].toUpperCase() : null;
}

/** The error's reference, when it came from a Drift API reply. */
export function errorRef(err: unknown): string | null {
  if (typeof err !== 'object' || err === null || !('ref' in err)) return null;
  const ref = (err as { ref?: unknown }).ref;
  return typeof ref === 'string' && ref !== '' ? ref : null;
}

/** "Text. Error ref 7F3K9A2B." when the error carries a reference. */
export function withErrorRef(text: string, err: unknown): string {
  const ref = errorRef(err);
  return ref ? `${text} Error ref ${ref}.` : text;
}
