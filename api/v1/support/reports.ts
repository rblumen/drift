// POST /api/v1/support/reports (spec-account-linking §5.9, §5.12 feedback, §6).
//
// Stores a problem report the user reviewed and chose to send. The caller comes
// from the verified token; the report is stored by submit_support_report, called
// as the caller (D18), which takes the reporter from auth.uid(). Diagnostics are
// rebuilt from a fixed set of fields, and an included portfolio snapshot is
// anonymized again and encrypted with the D10 keyring (api/_lib/support.ts).
// The maintainer gets "New report #N" by email, never its contents; a failed
// email doesn't fail the request.
//
// Nothing about the report is logged: the log line has the route, status,
// timing, user ID and error code, as for every route.
//
// Responses: 200 { ok: true, id } | 400 invalid_request | 401 | 403 mfa_required |
//            429 rate_limited (5 an hour per user) | 500 config_missing (a snapshot
//            without TOKEN_ENC_KEYS) | 503 db_unavailable / rate_limit_unavailable.

import type { SupabaseClient } from '@supabase/supabase-js';
import { bearerToken, verifyAccessToken } from '../../_lib/auth.js';
import { readJsonBody } from '../../_lib/body.js';
import { dbError } from '../../_lib/dbError.js';
import { sendReportNotice } from '../../_lib/email.js';
import { HttpError } from '../../_lib/errors.js';
import { handler, json, type RequestContext } from '../../_lib/handler.js';
import { enforceUserRateLimit, type RateLimitRule } from '../../_lib/rateLimit.js';
import { encryptSnapshot, MAX_BODY_CHARS, parseReport, type Diagnostics } from '../../_lib/support.js';
import { userClient } from '../../_lib/supabase.js';

export interface ReportsDb {
  submit(kind: 'problem' | 'feedback', description: string | null, diagnostics: Diagnostics, snapshotEnc: string | null): Promise<number>;
}

export interface ReportsDeps {
  verifyToken(token: string): Promise<{ userId: string }>;
  db(accessToken: string): ReportsDb;
  limit(userId: string, rule: RateLimitRule): Promise<void>;
  encrypt: typeof encryptSnapshot;
  notify(reportId: number, kind: 'problem' | 'feedback'): Promise<boolean>;
}

export const REPORT_RULE: RateLimitRule = { route: 'support.reports', windowSeconds: 3600, max: 5 };

export function supabaseReportsDb(client: SupabaseClient): ReportsDb {
  return {
    async submit(kind, description, diagnostics, snapshotEnc) {
      const { data, error } = await client.rpc('submit_support_report', {
        p_kind: kind, p_description: description, p_diagnostics: diagnostics, p_snapshot_enc: snapshotEnc,
      });
      if (error) throw dbError(error);
      const id = Number(data);
      if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(503, 'db_unavailable');
      return id;
    },
  };
}

export function createReportHandler(deps: ReportsDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    const token = bearerToken(request);
    if (token === null) throw new HttpError(401, 'auth_missing');
    const { userId } = await deps.verifyToken(token);
    ctx.setUserId(userId);
    await deps.limit(userId, REPORT_RULE);
    const report = parseReport(await readJsonBody(request, MAX_BODY_CHARS));
    const snapshotEnc = report.snapshot === null ? null : deps.encrypt(report.snapshot, userId);
    const id = await deps.db(token).submit(report.kind, report.description, report.diagnostics, snapshotEnc);
    try {
      await deps.notify(id, report.kind);
    } catch {
      // The report is stored; the notice is a convenience.
    }
    return json({ ok: true, id });
  };
}

export const defaultReportsDeps: ReportsDeps = {
  verifyToken: token => verifyAccessToken(token),
  db: token => supabaseReportsDb(userClient(token)),
  limit: (userId, rule) => enforceUserRateLimit(userId, rule),
  encrypt: encryptSnapshot,
  notify: (id, kind) => sendReportNotice(id, kind),
};

export const reportsRoute = handler({ route: 'support.reports', methods: ['POST'] }, createReportHandler(defaultReportsDeps));

export default { fetch: reportsRoute };
