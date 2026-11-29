// Sentry for `api/` only (spec-account-linking D21, §8). There is no client-side
// SDK; nothing in src/ may import this module (CI-enforced).
//
// What reaches Sentry: error type, stack frames (file, function, line), and the
// tags route, status and error_code, plus environment = DRIFT_ENV. Everything else
// is dropped in `scrubEvent`, which builds a new event from an allowlist rather than
// deleting known-bad fields, so a new SDK field can't slip through. In particular:
// no exception messages (they can quote input), no request data, user, breadcrumbs,
// local variables, extra, contexts, or server name.
//
// No-op when SENTRY_DSN is unset (local, tests, guest builds).

import * as Sentry from '@sentry/node';
import { env } from './env.js';

type SentryEvent = Sentry.ErrorEvent;
type StackFrame = NonNullable<NonNullable<SentryEvent['exception']>['values']>[number] extends infer V
  ? V extends { stacktrace?: { frames?: (infer F)[] } } ? F : never
  : never;

const ALLOWED_TAGS = ['route', 'status', 'error_code'] as const;

function scrubFrame(frame: StackFrame): StackFrame {
  const out: StackFrame = {};
  if (frame.filename !== undefined) out.filename = frame.filename;
  if (frame.abs_path !== undefined) out.abs_path = frame.abs_path;
  if (frame.module !== undefined) out.module = frame.module;
  if (frame.function !== undefined) out.function = frame.function;
  if (frame.lineno !== undefined) out.lineno = frame.lineno;
  if (frame.colno !== undefined) out.colno = frame.colno;
  if (frame.in_app !== undefined) out.in_app = frame.in_app;
  return out;
}

/** Build a fresh event holding only the allowed fields. Exported for tests. */
export function scrubEvent(event: SentryEvent): SentryEvent {
  const tags: Record<string, string> = {};
  for (const name of ALLOWED_TAGS) {
    const value = event.tags?.[name];
    if (typeof value === 'string' || typeof value === 'number') tags[name] = String(value);
  }
  const out: SentryEvent = {
    type: undefined,
    event_id: event.event_id,
    timestamp: event.timestamp,
    level: event.level,
    platform: event.platform,
    environment: event.environment,
    release: event.release,
    tags,
  };
  const values = event.exception?.values;
  if (values) {
    out.exception = {
      values: values.map(v => ({
        type: v.type,
        stacktrace: v.stacktrace?.frames ? { frames: v.stacktrace.frames.map(scrubFrame) } : undefined,
      })),
    };
  }
  return out;
}

let initialized = false;

/** Initialise once per function instance. Returns whether Sentry is active. */
export function initSentry(): boolean {
  if (initialized) return true;
  const dsn = env.sentryDsn();
  if (!dsn) return false;
  Sentry.init({
    dsn,
    environment: env.driftEnv() ?? 'unknown',
    release: env.gitShaShort(),
    // D21's `sendDefaultPii: false`. SDK v11 replaced that flag with
    // `dataCollection`, whose defaults collect everything, so every category is
    // switched off explicitly.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    // No automatic integrations: they add request data, console breadcrumbs, HTTP
    // spans and local variables. Errors are captured explicitly by the handler.
    defaultIntegrations: false,
    integrations: [],
    includeLocalVariables: false,
    enableRuntimeChannelInjection: false,
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,
    beforeSend: event => scrubEvent(event),
    beforeSendTransaction: () => null,
  });
  initialized = true;
  return true;
}

/** Report an error with only route, status and error code attached. Waits briefly
 *  for delivery, since the function instance may freeze after responding. */
export async function captureError(
  err: unknown,
  tags: { route: string; status: number; errorCode: string },
): Promise<void> {
  if (!initSentry()) return;
  Sentry.withScope(scope => {
    scope.setTag('route', tags.route);
    scope.setTag('status', String(tags.status));
    scope.setTag('error_code', tags.errorCode);
    Sentry.captureException(err);
  });
  await Sentry.flush(2000);
}
