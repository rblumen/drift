// Problem reports (spec-account-linking §5.9, §4.2 `support_reports`).
//
// The browser shows the user the whole report before sending it. The server
// still treats it as untrusted: diagnostics are rebuilt from a fixed set of
// fields with bounded, scrubbed strings (anything else is dropped), and the
// optional portfolio snapshot must parse as an AppState and is anonymized again
// (src/ingest/reportSafety.ts) before it is encrypted with the D10 keyring.
//
// The snapshot's encryption context is `support_reports:<user_id>`, so a
// ciphertext moved onto another user's report fails to decrypt. The plaintext is
// the anonymized AppState as JSON: a file the app's ↑ Load button reads.

import { appStateSchema, type AppState } from '../../src/ingest/schema.js';
import { anonymizeSnapshot, scrubMessage, scrubStack } from '../../src/ingest/reportSafety.js';
import { encrypt, encryptionContext, type Keyring } from './crypto.js';
import { badRequest } from './errors.js';

export interface ReportInput {
  kind: 'problem' | 'feedback';
  description: string | null;
  diagnostics: Diagnostics;
  snapshot: AppState | null;
}

export interface Diagnostics {
  app: string | null;
  sha: string | null;
  browser: string | null;
  tab: string | null;
  errors: { message: string; stack: string | null; at: string | null }[];
  failedRequests: { path: string; status: number; code: string; requestId: string | null; at: string | null }[];
  syncRuns: {
    id: number; trigger: string; status: string; errorCode: string | null;
    startedAt: string | null; finishedAt: string | null;
    accountsTotal: number | null; accountsSynced: number | null;
  }[];
}

export const MAX_BODY_CHARS = 1_500_000;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const obj = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const arr = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(-max) : []);
const str = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null;
const code = (v: unknown): string | null => (typeof v === 'string' && CODE.test(v) ? v : null);
const iso = (v: unknown): string | null => (typeof v === 'string' && ISO.test(v) ? v : null);
const int = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1e12 ? v : null;

/** Diagnostics from a fixed set of fields; anything unknown or malformed is dropped. */
export function cleanDiagnostics(raw: unknown): Diagnostics {
  const d = obj(raw);
  return {
    app: str(d.app, 60),
    sha: typeof d.sha === 'string' && /^[0-9a-f]{7,40}$/.test(d.sha) ? d.sha : null,
    browser: str(d.browser, 300),
    tab: code(d.tab),
    errors: arr(d.errors, 10).map(e => {
      const o = obj(e);
      return { message: scrubMessage(str(o.message, 300) ?? 'Error'), stack: scrubStack(str(o.stack, 4000)), at: iso(o.at) };
    }),
    failedRequests: arr(d.failedRequests, 20).flatMap(e => {
      const o = obj(e);
      const path = typeof o.path === 'string' && /^[a-z0-9_:/-]{1,80}$/.test(o.path) ? o.path : null;
      const status = int(o.status);
      const c = code(o.code);
      if (path === null || status === null || status > 599 || c === null) return [];
      return [{ path, status, code: c, requestId: typeof o.requestId === 'string' && UUID.test(o.requestId) ? o.requestId : null, at: iso(o.at) }];
    }),
    syncRuns: arr(d.syncRuns, 10).flatMap(e => {
      const o = obj(e);
      const id = int(o.id);
      const trigger = code(o.trigger);
      const status = code(o.status);
      if (id === null || trigger === null || status === null) return [];
      return [{
        id, trigger, status, errorCode: code(o.errorCode),
        startedAt: iso(o.startedAt), finishedAt: iso(o.finishedAt),
        accountsTotal: int(o.accountsTotal), accountsSynced: int(o.accountsSynced),
      }];
    }),
  };
}

/** The request body, validated. 400 invalid_request for anything malformed. */
export function parseReport(raw: unknown): ReportInput {
  const b = obj(raw);
  if (Object.keys(b).length === 0) throw badRequest();
  const kind = b.kind ?? 'problem';
  if (kind !== 'problem' && kind !== 'feedback') throw badRequest();
  if (b.description !== undefined && b.description !== null && typeof b.description !== 'string') throw badRequest();
  const description = typeof b.description === 'string' ? b.description.trim() : '';
  if (description.length > 4000) throw badRequest();
  let snapshot: AppState | null = null;
  if (b.snapshot !== undefined && b.snapshot !== null) {
    const parsed = appStateSchema.safeParse(b.snapshot);
    if (!parsed.success) throw badRequest();
    snapshot = anonymizeSnapshot(parsed.data as AppState);
  }
  return { kind, description: description === '' ? null : description, diagnostics: cleanDiagnostics(b.diagnostics), snapshot };
}

/** The snapshot as stored: anonymized AppState JSON, encrypted for this user. */
export function encryptSnapshot(snapshot: AppState, userId: string, ring?: Keyring): string {
  return encrypt(JSON.stringify(snapshot), encryptionContext('support_reports', userId), ring);
}
