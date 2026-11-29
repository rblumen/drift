// One structured JSON log line per request (spec-account-linking §6, §8, D21).
//
// Fields are copied from an allowlist, so nothing else can ride along: request ID,
// route, method, status, duration, internal user ID, error code. Never bodies,
// headers, emails, amounts, account names, or raw tickers (use tickerRef.ts).

export interface RequestLogEntry {
  requestId: string;
  route: string;
  method: string;
  status: number;
  durationMs: number;
  /** Internal Drift user ID (the token's `sub`), when the caller was verified. */
  userId?: string | null;
  /** Fixed-vocabulary error code, e.g. 'auth_invalid'. */
  errorCode?: string | null;
}

export type LogSink = (line: string) => void;

const defaultSink: LogSink = line => console.log(line);

export function formatRequestLog(entry: RequestLogEntry): string {
  return JSON.stringify({
    level: entry.status >= 500 ? 'error' : entry.status >= 400 ? 'warn' : 'info',
    msg: 'request',
    request_id: entry.requestId,
    route: entry.route,
    method: entry.method,
    status: entry.status,
    duration_ms: Math.round(entry.durationMs),
    user_id: entry.userId ?? null,
    error_code: entry.errorCode ?? null,
  });
}

export function logRequest(entry: RequestLogEntry, sink: LogSink = defaultSink): void {
  sink(formatRequestLog(entry));
}
