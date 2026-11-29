import type { ErrorEvent } from '@sentry/node';
import { describe, expect, it } from 'vitest';
import { scrubEvent } from './sentry.js';

// A worst-case synthetic event: every field an SDK or integration might fill.
const dirty = {
  type: undefined,
  event_id: 'abc123',
  timestamp: 1_800_000_000,
  level: 'error',
  platform: 'node',
  environment: 'staging',
  release: 'deadbee',
  server_name: 'host-1',
  message: 'Failed for user someone@example.test with 12345.67',
  user: { id: 'u1', email: 'someone@example.test', ip_address: '203.0.113.9' },
  request: {
    url: 'https://example.test/api/v1/x?ticker=VTI',
    method: 'POST',
    data: '{"amount":12345.67}',
    headers: { authorization: 'Bearer token-value', cookie: 'c=1' },
    query_string: 'ticker=VTI',
    cookies: { c: '1' },
  },
  tags: { route: 'health', status: '500', error_code: 'internal_error', ticker: 'VTI', email: 'someone@example.test' },
  extra: { body: { amount: 12345.67 } },
  contexts: { runtime: { name: 'node' }, state: { holdings: ['VTI'] } },
  breadcrumbs: [{ message: 'fetch https://example.test?ticker=VTI' }],
  fingerprint: ['VTI'],
  exception: {
    values: [{
      type: 'TypeError',
      value: 'Cannot read amount 12345.67 for VTI',
      mechanism: { type: 'generic', handled: true, data: { ticker: 'VTI' } },
      stacktrace: {
        frames: [{
          filename: 'api/v1/health.ts',
          abs_path: '/var/task/api/v1/health.ts',
          function: 'handler',
          lineno: 10,
          colno: 5,
          in_app: true,
          context_line: 'const ticker = "VTI";',
          pre_context: ['secret'],
          post_context: ['secret'],
          vars: { ticker: 'VTI', amount: 12345.67 },
        }],
      },
    }],
  },
} as unknown as ErrorEvent;

describe('scrubEvent (Sentry beforeSend)', () => {
  const out = scrubEvent(dirty);
  const text = JSON.stringify(out);

  it('keeps route, status, error code, error type, stack, and environment', () => {
    expect(out.tags).toEqual({ route: 'health', status: '500', error_code: 'internal_error' });
    expect(out.environment).toBe('staging');
    expect(out.exception?.values?.[0]?.type).toBe('TypeError');
    expect(out.exception?.values?.[0]?.stacktrace?.frames?.[0]).toEqual({
      filename: 'api/v1/health.ts',
      abs_path: '/var/task/api/v1/health.ts',
      function: 'handler',
      lineno: 10,
      colno: 5,
      in_app: true,
    });
  });

  it('drops messages, request, user, extra, contexts, breadcrumbs, and frame data', () => {
    for (const field of ['message', 'request', 'user', 'extra', 'contexts', 'breadcrumbs', 'server_name', 'fingerprint']) {
      expect(out).not.toHaveProperty(field);
    }
    expect(out.exception?.values?.[0]).not.toHaveProperty('value');
    expect(out.exception?.values?.[0]).not.toHaveProperty('mechanism');
  });

  it('leaves no trace of the synthetic sensitive values', () => {
    for (const needle of ['VTI', '12345', 'example.test', 'token-value', '203.0.113', 'secret', 'host-1']) {
      expect(text).not.toContain(needle);
    }
  });

  it('handles events without exceptions or tags', () => {
    const bare = scrubEvent({ type: undefined, event_id: 'x' } as ErrorEvent);
    expect(bare.tags).toEqual({});
    expect(bare.exception).toBeUndefined();
  });
});
