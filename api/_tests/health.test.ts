// GET /api/v1/health with the database and token verification mocked.
// (Tests live in api/_tests/ because Vercel turns every non-underscore file under
// api/ into a function.)

import { describe, expect, it, vi } from 'vitest';
import { HttpError } from '../_lib/errors.js';
import { handler } from '../_lib/handler.js';
import { createHealthHandler, type HealthBody, type HealthDeps } from '../v1/health.js';

const CRON_SECRET = 'cron-secret-for-tests-only';

function setup(overrides: Partial<HealthDeps> = {}) {
  const deps: HealthDeps = {
    pingDb: vi.fn(async () => true),
    verifyToken: vi.fn(async (t: string) => {
      if (t === 'good-user-token') return { userId: 'user-1' };
      throw new HttpError(401, 'auth_invalid');
    }),
    cronSecret: () => CRON_SECRET,
    driftEnv: () => 'staging',
    sha: () => 'abc1234',
    ...overrides,
  };
  const lines: string[] = [];
  const route = handler({ route: 'health', methods: ['GET'], sink: l => lines.push(l) }, createHealthHandler(deps));
  const call = async (auth?: string) => {
    const res = await route(new Request('https://example.test/api/v1/health', { headers: auth ? { Authorization: auth } : {} }));
    return { status: res.status, body: (await res.json()) as HealthBody, log: JSON.parse(lines[lines.length - 1]) };
  };
  return { deps, call };
}

describe('GET /api/v1/health', () => {
  it('anonymous: pings the DB and reports auth none', async () => {
    const { deps, call } = setup();
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, env: 'staging', sha: 'abc1234', db: 'ok', auth: 'none' });
    expect(deps.pingDb).toHaveBeenCalledTimes(1);
    expect(deps.verifyToken).not.toHaveBeenCalled();
  });

  it('Vercel Cron (CRON_SECRET bearer): pings the DB without treating it as a user token', async () => {
    const { deps, call } = setup();
    const { status, body } = await call(`Bearer ${CRON_SECRET}`);
    expect(status).toBe(200);
    expect(body.auth).toBe('cron');
    expect(deps.pingDb).toHaveBeenCalledTimes(1);
    expect(deps.verifyToken).not.toHaveBeenCalled();
  });

  it('user token: verifies and logs the user ID', async () => {
    const { call } = setup();
    const { body, log } = await call('Bearer good-user-token');
    expect(body.auth).toBe('verified');
    expect(log.user_id).toBe('user-1');
  });

  it('bad token: reports invalid, still 200 when the DB is fine', async () => {
    const { call } = setup();
    const { status, body, log } = await call('Bearer forged');
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, auth: 'invalid' });
    expect(log.user_id).toBeNull();
    expect(log.error_code).toBe('auth_invalid');
  });

  it('malformed Authorization header: invalid', async () => {
    const { call } = setup();
    expect((await call('Basic abc')).body.auth).toBe('invalid');
  });

  it('without CRON_SECRET configured, a bearer is just a token', async () => {
    const { deps, call } = setup({ cronSecret: () => undefined });
    expect((await call(`Bearer ${CRON_SECRET}`)).body.auth).toBe('invalid');
    expect(deps.verifyToken).toHaveBeenCalledTimes(1);
  });

  it('DB down (false or throw): 503, db error, ok false', async () => {
    for (const pingDb of [async () => false, async () => { throw new Error('ECONNREFUSED'); }]) {
      const { call } = setup({ pingDb });
      const { status, body, log } = await call();
      expect(status).toBe(503);
      expect(body).toMatchObject({ ok: false, db: 'error' });
      expect(log.error_code).toBe('db_unavailable');
    }
  });

  it('returns only the five documented fields, and unknown env when DRIFT_ENV is unset', async () => {
    const { call } = setup({ driftEnv: () => undefined });
    const { body } = await call('Bearer good-user-token');
    expect(Object.keys(body).sort()).toEqual(['auth', 'db', 'env', 'ok', 'sha']);
    expect(body.env).toBe('unknown');
    expect(JSON.stringify(body)).not.toContain('user-1');
  });
});
