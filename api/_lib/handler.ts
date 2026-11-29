// Wrapper for every `api/v1/` route: request ID, timing, one log line, errors as
// JSON `{ error: <code> }`, and scrubbed Sentry capture for unexpected failures.
//
// Usage (Vercel's Web-standard signature):
//   export default { fetch: handler({ route: 'health', methods: ['GET'] }, async (req, ctx) => …) };

import { randomUUID } from 'node:crypto';
import { MissingEnvError } from './env.js';
import { HttpError } from './errors.js';
import { logRequest, type LogSink } from './log.js';
import { captureError } from './sentry.js';

export interface RequestContext {
  requestId: string;
  route: string;
  /** Record the verified caller for the log line. */
  setUserId(userId: string): void;
  /** Record a non-fatal error code for the log line (e.g. a degraded health check). */
  setErrorCode(code: string): void;
}

export interface HandlerOptions {
  /** Stable route label for logs and Sentry, e.g. 'health'. Never a raw path with IDs. */
  route: string;
  methods: readonly string[];
  /** Log destination (tests). */
  sink?: LogSink;
}

const BASE_HEADERS = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...headers } });
}

export function handler(
  opts: HandlerOptions,
  fn: (request: Request, ctx: RequestContext) => Promise<Response>,
): (request: Request) => Promise<Response> {
  return async request => {
    const started = performance.now();
    const requestId = randomUUID();
    let userId: string | null = null;
    let errorCode: string | null = null;
    const ctx: RequestContext = {
      requestId,
      route: opts.route,
      setUserId: id => { userId = id; },
      setErrorCode: code => { errorCode = code; },
    };

    let response: Response;
    if (!opts.methods.includes(request.method)) {
      errorCode = 'method_not_allowed';
      response = json({ error: errorCode }, 405, { Allow: opts.methods.join(', ') });
    } else {
      try {
        response = await fn(request, ctx);
      } catch (err) {
        if (err instanceof HttpError) {
          errorCode = err.code;
          response = json({ error: err.code }, err.status);
        } else {
          // Unexpected: a bug or missing configuration. The response says only
          // which kind; the variable name stays in the server-side error.
          errorCode = err instanceof MissingEnvError ? err.code : 'internal_error';
          response = json({ error: errorCode }, 500);
        }
        if (response.status >= 500) {
          try {
            await captureError(err, { route: opts.route, status: response.status, errorCode });
          } catch {
            // Monitoring must never turn an error response into a crash.
          }
        }
      }
    }

    try {
      response.headers.set('X-Request-Id', requestId);
    } catch {
      // Immutable headers (a proxied Response): the log line still has the ID.
    }
    logRequest({
      requestId,
      route: opts.route,
      method: request.method,
      status: response.status,
      durationMs: performance.now() - started,
      userId,
      errorCode,
    }, opts.sink);
    return response;
  };
}
