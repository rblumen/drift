import { describe, expect, it } from 'vitest';
import { MissingEnvError } from './env.js';
import { HttpError } from './errors.js';
import { handler, json } from './handler.js';
import { formatRequestLog } from './log.js';

function capture() {
  const lines: string[] = [];
  return { lines, sink: (l: string) => lines.push(l), last: () => JSON.parse(lines[lines.length - 1]) };
}

const req = (method = 'GET') => new Request('https://example.test/api/v1/thing', {
  method,
  headers: { Authorization: 'Bearer secret-token-value' },
  body: method === 'POST' ? JSON.stringify({ email: 'someone@example.test', amount: 12345.67 }) : undefined,
});

describe('handler wrapper', () => {
  it('passes the response through and logs one allowlisted line', async () => {
    const log = capture();
    const route = handler({ route: 'thing', methods: ['GET', 'POST'], sink: log.sink }, async (_r, ctx) => {
      ctx.setUserId('user-1');
      return json({ fine: true });
    });
    const res = await route(req('POST'));
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(log.lines).toHaveLength(1);
    const line = log.last();
    expect(Object.keys(line).sort()).toEqual(
      ['duration_ms', 'error_code', 'level', 'method', 'msg', 'request_id', 'route', 'status', 'user_id'],
    );
    expect(line).toMatchObject({ route: 'thing', method: 'POST', status: 200, user_id: 'user-1', error_code: null });
    expect(line.request_id).toBe(res.headers.get('X-Request-Id'));
    for (const needle of ['secret-token-value', 'example.test', '12345']) {
      expect(log.lines[0]).not.toContain(needle);
    }
  });

  it('maps HttpError to its status and code', async () => {
    const log = capture();
    const route = handler({ route: 'thing', methods: ['GET'], sink: log.sink }, async () => {
      throw new HttpError(401, 'auth_invalid');
    });
    const res = await route(req());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'auth_invalid' });
    expect(log.last()).toMatchObject({ status: 401, error_code: 'auth_invalid', level: 'warn' });
  });

  it('hides unexpected errors behind internal_error, without the message', async () => {
    const log = capture();
    const route = handler({ route: 'thing', methods: ['GET'], sink: log.sink }, async () => {
      throw new Error('boom with VTI 12345.67');
    });
    const res = await route(req());
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ error: 'internal_error' });
    expect(body + log.lines.join('')).not.toContain('VTI');
  });

  it('reports missing configuration without naming the variable to the client', async () => {
    const route = handler({ route: 'thing', methods: ['GET'], sink: () => {} }, async () => {
      throw new MissingEnvError('SUPABASE_SECRET_KEY');
    });
    const res = await route(req());
    const body = await res.text();
    expect(res.status).toBe(500);
    expect(JSON.parse(body)).toEqual({ error: 'config_missing' });
    expect(body).not.toContain('SUPABASE');
  });

  it('rejects other methods with 405 and Allow', async () => {
    const log = capture();
    let called = false;
    const route = handler({ route: 'thing', methods: ['GET'], sink: log.sink }, async () => {
      called = true;
      return json({});
    });
    const res = await route(req('POST'));
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('GET');
    expect(called).toBe(false);
    expect(log.last().error_code).toBe('method_not_allowed');
  });
});

describe('formatRequestLog', () => {
  it('ignores fields outside the allowlist', () => {
    const entry = { requestId: 'r', route: 'x', method: 'GET', status: 200, durationMs: 1.6, email: 'someone@example.test' };
    const line = formatRequestLog(entry as Parameters<typeof formatRequestLog>[0]);
    expect(line).not.toContain('example.test');
    expect(JSON.parse(line).duration_ms).toBe(2);
  });
});
