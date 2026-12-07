// POST /api/v1/waitlist with the rate limiter and database stubbed.

import { describe, expect, it, vi } from 'vitest';
import { HttpError } from '../_lib/errors.js';
import { handler } from '../_lib/handler.js';
import { createWaitlistHandler, type WaitlistDeps, type WaitlistRow } from '../v1/waitlist.js';

function setup(overrides: Partial<WaitlistDeps> = {}) {
  const rows: WaitlistRow[] = [];
  const deps: WaitlistDeps = {
    limit: vi.fn(async () => {}),
    insert: vi.fn(async row => { rows.push(row); }),
    ...overrides,
  };
  const lines: string[] = [];
  const route = handler({ route: 'waitlist', methods: ['POST'], sink: l => lines.push(l) }, createWaitlistHandler(deps));
  const post = async (body: unknown, raw = false, contentType: string | null = 'application/json') => {
    const res = await route(new Request('https://example.test/api/v1/waitlist', {
      method: 'POST',
      headers: contentType === null ? {} : { 'Content-Type': contentType },
      body: raw ? (body as string) : JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json(), log: lines[lines.length - 1] };
  };
  return { deps, rows, post };
}

const valid = { email: 'Person@Example.com ', interest: 'beta' };

describe('POST /api/v1/waitlist: JSON only (no cross-site form posts)', () => {
  it.each([
    ['no Content-Type', null],
    ['a form post', 'application/x-www-form-urlencoded'],
    ['a multipart form', 'multipart/form-data; boundary=x'],
    ['text/plain (no-cors fetch)', 'text/plain;charset=UTF-8'],
    ['a JSON look-alike', 'application/json-patch+json'],
  ])('400 invalid_request for %s, before the rate limit or the database', async (_n, type) => {
    const { post, rows, deps } = setup();
    expect(await post(valid, false, type)).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    expect(deps.limit).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
  });

  it('a honeypot hit sent as a form also stores nothing', async () => {
    const { post, rows } = setup();
    expect((await post({ ...valid, website: 'x' }, false, 'text/plain')).status).toBe(400);
    expect(rows).toEqual([]);
  });

  it.each(['application/json', 'application/json; charset=utf-8', 'Application/JSON'])('accepts %s', async type => {
    const { post, rows } = setup();
    expect((await post(valid, false, type)).status).toBe(200);
    expect(rows).toHaveLength(1);
  });
});

describe('POST /api/v1/waitlist', () => {
  it('stores a minimal entry (email lower-cased and trimmed)', async () => {
    const { rows, post, deps } = setup();
    const { status, body } = await post(valid);
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true });
    expect(rows).toEqual([{
      email: 'person@example.com', interest: 'beta', heard_from: null,
      heard_from_detail: null, note: null, updates_opt_in: false,
    }]);
    expect(deps.limit).toHaveBeenCalledTimes(1);
  });

  it('stores the optional fields', async () => {
    const { rows, post } = setup();
    await post({ ...valid, heardFrom: 'reddit', heardFromDetail: ' r/personalfinance ', note: 'Schwab, Fidelity', updatesOptIn: true });
    expect(rows[0]).toMatchObject({
      heard_from: 'reddit', heard_from_detail: 'r/personalfinance', note: 'Schwab, Fidelity', updates_opt_in: true,
    });
  });

  it('honeypot: answers 200, stores nothing, spends no rate-limit budget', async () => {
    const { rows, post, deps } = setup();
    const { status, body } = await post({ ...valid, website: 'http://spam.example' });
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true });
    expect(rows).toEqual([]);
    expect(deps.insert).not.toHaveBeenCalled();
    expect(deps.limit).not.toHaveBeenCalled();
  });

  it.each([
    ['missing email', { interest: 'beta' }],
    ['non-string email', { email: 5, interest: 'beta' }],
    ['no @', { email: 'nope.example.com', interest: 'beta' }],
    ['no dot in domain', { email: 'a@b', interest: 'beta' }],
    ['space inside', { email: 'a b@example.com', interest: 'beta' }],
    ['too long', { email: `${'a'.repeat(250)}@example.com`, interest: 'beta' }],
    ['premium not accepted yet', { email: 'a@example.com', interest: 'premium' }],
    ['missing interest', { email: 'a@example.com' }],
    ['unknown heardFrom', { ...valid, heardFrom: 'billboard' }],
    ['detail too long', { ...valid, heardFromDetail: 'x'.repeat(201) }],
    ['note too long', { ...valid, note: 'x'.repeat(301) }],
    ['note not a string', { ...valid, note: ['Schwab'] }],
    ['updatesOptIn not a boolean', { ...valid, updatesOptIn: 'yes' }],
    ['array body', [valid]],
    ['null body', null],
  ])('400 invalid_request: %s', async (_name, payload) => {
    const { post, rows, deps } = setup();
    const { status, body } = await post(payload);
    expect(status).toBe(400);
    expect(body).toEqual({ error: 'invalid_request' });
    expect(rows).toEqual([]);
    expect(deps.limit).not.toHaveBeenCalled();
  });

  it('400 for malformed JSON and oversized bodies', async () => {
    const { post } = setup();
    expect((await post('{not json', true)).status).toBe(400);
    expect((await post(JSON.stringify({ ...valid, note: 'x'.repeat(5000) }), true)).status).toBe(400);
  });

  it('429 when rate limited, 503 when the limiter fails; nothing stored', async () => {
    for (const [err, status] of [[new HttpError(429, 'rate_limited'), 429], [new HttpError(503, 'rate_limit_unavailable'), 503]] as const) {
      const { post, rows } = setup({ limit: async () => { throw err; } });
      const res = await post(valid);
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ error: err.code });
      expect(rows).toEqual([]);
    }
  });

  it('503 when the insert fails', async () => {
    const { post } = setup({ insert: async () => { throw new HttpError(503, 'waitlist_unavailable'); } });
    const res = await post(valid);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'waitlist_unavailable' });
  });

  it('a duplicate looks like any other success (insert does not throw)', async () => {
    const { post } = setup({ insert: async () => {} });
    const a = await post(valid);
    const b = await post(valid);
    expect(a).toMatchObject({ status: 200, body: { ok: true } });
    expect(b).toMatchObject({ status: 200, body: { ok: true } });
  });

  it('405 for other methods', async () => {
    const { deps } = setup();
    const route = handler({ route: 'waitlist', methods: ['POST'], sink: () => {} }, createWaitlistHandler(deps));
    expect((await route(new Request('https://example.test/api/v1/waitlist'))).status).toBe(405);
  });

  it('the log line never contains the email or other body text', async () => {
    const { post } = setup();
    const { log } = await post({ ...valid, note: 'secret-brokerage-note', heardFromDetail: 'secret-detail' });
    expect(log).not.toMatch(/example\.com|secret-/i);
    expect(JSON.parse(log)).toMatchObject({ route: 'waitlist', status: 200 });
  });
});
