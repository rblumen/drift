// api/v1/snaptrade/* foundation (#286): linking access, the SDK wrapper (personal key only),
// and the connect / connections routes, with SnapTrade mocked.
// Synthetic IDs only.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdkCalls: { method: string; args: Record<string, unknown> }[] = [];
const sdkConfigs: unknown[] = [];
const sdkBehaviour: { fail?: unknown; data?: unknown } = {};

vi.mock('snaptrade-typescript-sdk', () => {
  const respond = (method: string) => async (args: Record<string, unknown>) => {
    sdkCalls.push({ method, args });
    if (sdkBehaviour.fail !== undefined) throw sdkBehaviour.fail;
    return { data: sdkBehaviour.data, status: 200 };
  };
  class Snaptrade {
    authentication = {
      loginSnapTradeUser: respond('loginSnapTradeUser'),
      registerSnapTradeUser: respond('registerSnapTradeUser'),
    };
    connections = {
      listBrokerageAuthorizations: respond('listBrokerageAuthorizations'),
      deleteConnection: respond('deleteConnection'),
    };
    accountInformation = {
      listUserAccounts: respond('listUserAccounts'),
      getAllAccountPositions: respond('getAllAccountPositions'),
      getUserAccountBalance: respond('getUserAccountBalance'),
    };
    constructor(config: unknown) { sdkConfigs.push(config); }
  }
  const SnaptradeAuth = {
    personalApiKey: (p: object) => ({ mode: 'personalApiKey', ...p }),
    commercialApiKey: (p: object) => ({ mode: 'commercialApiKey', ...p }),
  };
  return { Snaptrade, SnaptradeAuth };
});

import { HttpError } from '../_lib/errors.js';
import { brokerageWriter, type BrokerageWriter } from '../_lib/brokerageWriter.js';
import { dbError } from '../_lib/dbError.js';
import { handler } from '../_lib/handler.js';
import { LINKING_RATE_RULES, linkingContext, supabaseLinkingDb, type LinkingDb, type LinkingDeps, type LoginSummary } from '../_lib/linking.js';
import {
  createSnapTradeApi,
  requireLinkingAccess,
  snapTradeHttpError,
  snaptradeMode,
  type SnapTradeApi,
} from '../_lib/snaptrade.js';
import { createConnectHandler, RETURN_PATH } from '../v1/snaptrade/connect.js';
import { createConnectionsHandler } from '../v1/snaptrade/connections/index.js';
import { connectionIdFrom, createDeleteConnectionHandler } from '../v1/snaptrade/connections/[id].js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const LOGIN = '0a1b2c3d-0000-4000-8000-000000000001';

const ENV_KEYS = ['SNAPTRADE_MODE', 'SNAPTRADE_CLIENT_ID', 'SNAPTRADE_CONSUMER_KEY', 'SNAPTRADE_PERSONAL_OWNER'] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  sdkCalls.length = 0;
  sdkConfigs.length = 0;
  delete sdkBehaviour.fail;
  delete sdkBehaviour.data;
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const httpCode = async (p: Promise<unknown> | (() => unknown)) => {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    return e instanceof HttpError ? `${e.status} ${e.code}` : `other: ${String(e)}`;
  }
  return 'ok';
};

// ─── Linking access ──────────────────────────────────────────────────────────

describe('snaptradeMode', () => {
  it('is null (linking off) when SNAPTRADE_MODE is unset or blank', () => {
    delete process.env.SNAPTRADE_MODE;
    expect(snaptradeMode()).toBeNull();
    process.env.SNAPTRADE_MODE = '  ';
    expect(snaptradeMode()).toBeNull();
  });

  it('reads personal, case-insensitively', () => {
    process.env.SNAPTRADE_MODE = 'Personal';
    expect(snaptradeMode()).toBe('personal');
  });

  it.each(['commercial', 'sandbox'])('rejects %s as a configuration error (commercial mode is M9)', async value => {
    process.env.SNAPTRADE_MODE = value;
    expect(await httpCode(() => snaptradeMode())).toBe('500 config_invalid');
  });
});

describe('requireLinkingAccess', () => {
  it.each([
    ['linking off', OWNER, null, OWNER, '403 linking_unavailable'],
    ['not the owner', OTHER, 'personal', OWNER, '403 linking_unavailable'],
    ['no owner configured', OWNER, 'personal', undefined, '403 linking_unavailable'],
    ['the owner', OWNER, 'personal', OWNER, 'ok'],
  ] as const)('%s → %s', async (_n, user, mode, owner, expected) => {
    expect(await httpCode(() => requireLinkingAccess(user, mode, owner))).toBe(expected);
  });
});

// ─── SDK wrapper ─────────────────────────────────────────────────────────────

describe('createSnapTradeApi', () => {
  beforeEach(() => {
    process.env.SNAPTRADE_CLIENT_ID = 'TEST-CLIENT';
    process.env.SNAPTRADE_CONSUMER_KEY = 'test-consumer-key';
  });

  it('read-only portal link with the personal key, no user credentials sent', async () => {
    sdkBehaviour.data = { redirectURI: 'https://portal.example.test/abc' };
    const url = await createSnapTradeApi().connectUrl({
      customRedirect: 'https://drift.example.test/?linked=1',
    });
    expect(url).toBe('https://portal.example.test/abc');
    expect(sdkConfigs).toMatchObject([{ auth: { mode: 'personalApiKey', clientId: 'TEST-CLIENT', consumerKey: 'test-consumer-key' } }]);
    expect(sdkCalls).toEqual([{
      method: 'loginSnapTradeUser',
      args: { connectionType: 'read', customRedirect: 'https://drift.example.test/?linked=1' },
    }]);
  });

  it('reconnect passes through', async () => {
    sdkBehaviour.data = { redirectURI: 'https://portal.example.test/abc' };
    await createSnapTradeApi().connectUrl({ reconnect: LOGIN });
    expect(sdkCalls[0].args).toEqual({ connectionType: 'read', reconnect: LOGIN });
  });

  it('rejects a portal response without an https URL', async () => {
    sdkBehaviour.data = { redirectURI: 'javascript:alert(1)' };
    expect(await httpCode(createSnapTradeApi().connectUrl())).toBe('502 snaptrade_unavailable');
  });

  it('passes the account ID to positions and balances', async () => {
    const api = createSnapTradeApi();
    sdkBehaviour.data = { results: [] };
    expect(await api.positions('acct-1')).toEqual({ results: [] });
    sdkBehaviour.data = [];
    expect(await api.balances('acct-1')).toEqual([]);
    expect(sdkCalls.map(c => c.args)).toEqual([{ accountId: 'acct-1' }, { accountId: 'acct-1' }]);
  });

  it.each([null, {}, { detail: 'x' }, 'text'])('a malformed reply (%j) is a failure, never "nothing there"', async data => {
    const api = createSnapTradeApi();
    sdkBehaviour.data = data;
    for (const p of [api.positions('a'), api.balances('a'), api.listAccounts(), api.listConnections()]) {
      expect(await httpCode(p)).toBe('502 snaptrade_unavailable');
    }
  });

  it('deleteConnection: true when removed, false when SnapTrade has no such connection', async () => {
    const api = createSnapTradeApi();
    expect(await api.deleteConnection(LOGIN)).toBe(true);
    expect(sdkCalls[0].args).toEqual({ connectionId: LOGIN });
    sdkBehaviour.fail = { status: 404 };
    expect(await api.deleteConnection(LOGIN)).toBe(false);
  });

  it('needs the keys only when a call is made', async () => {
    delete process.env.SNAPTRADE_CLIENT_ID;
    const api = createSnapTradeApi();
    expect(await httpCode(api.listConnections())).toMatch(/^other: .*SNAPTRADE_CLIENT_ID/);
  });

  it('SnapTrade failures become fixed codes, without SnapTrade text or request config', async () => {
    const leaky = Object.assign(new Error('Request failed: consumerKey=test-consumer-key'), {
      response: { status: 500, config: { headers: { Signature: 'sig' } } },
    });
    sdkBehaviour.fail = leaky;
    const err = (await createSnapTradeApi().listAccounts().catch(e => e)) as HttpError;
    expect(err).toBeInstanceOf(HttpError);
    expect(err.code).toBe('snaptrade_unavailable');
    expect(err.message).not.toMatch(/consumer|sig/i);
  });

  it.each([
    [{ response: { status: 401 } }, '502 snaptrade_auth_failed'],
    [{ status: 403 }, '502 snaptrade_auth_failed'],
    [new Error('socket hang up'), '502 snaptrade_unavailable'],
  ])('maps %j to %s', (err, expected) => {
    const e = snapTradeHttpError(err);
    expect(`${e.status} ${e.code}`).toBe(expected);
  });
});

// ─── Routes ──────────────────────────────────────────────────────────────────

const fakeApi = (overrides: Partial<SnapTradeApi> = {}): SnapTradeApi => ({
  connectUrl: vi.fn(async () => 'https://portal.example.test/x'),
  listConnections: vi.fn(async () => []),
  listAccounts: vi.fn(async () => []),
  positions: vi.fn(async () => ({ results: [] })),
  balances: vi.fn(async () => []),
  deleteConnection: vi.fn(async () => true),
  ...overrides,
});

const login = (over: Partial<LoginSummary> = {}): LoginSummary => ({
  id: LOGIN, institution: 'Brokerage A', status: 'ok', created_at: '2026-12-01T00:00:00Z',
  accounts: 2, last_synced_at: '2026-12-01T01:00:00Z', ...over,
});

function setup(opts: {
  user?: string; mode?: 'personal' | null; db?: Partial<LinkingDb>; writer?: Partial<BrokerageWriter>; api?: Partial<SnapTradeApi>;
  limit?: LinkingDeps['limit'];
} = {}) {
  const api = fakeApi(opts.api);
  const db: LinkingDb = {
    ownLogins: vi.fn(async () => [login()]),
    ownsLogin: vi.fn(async (_u: string, id: string) => id === LOGIN),
    requireSession: vi.fn(async () => opts.user ?? OWNER),
    ...opts.db,
  };
  const writer: BrokerageWriter = {
    upsert: vi.fn(async () => ({ loginIds: [], accountIds: [], missing: 0, removing: [], overdue: [] })),
    replaceHoldings: vi.fn(async () => true),
    deleteLogin: vi.fn(async () => true),
    finishSync: vi.fn(async () => {}),
    ...opts.writer,
  };
  const writerFor = vi.fn((_userId: string) => writer);
  const deps: LinkingDeps = {
    verifyToken: vi.fn(async token => {
      if (token !== 'good-token') throw new HttpError(401, 'auth_invalid');
      return { userId: opts.user ?? OWNER };
    }),
    mode: () => (opts.mode === undefined ? 'personal' : opts.mode),
    personalOwner: () => OWNER,
    api: () => api,
    db: () => db,
    writer: writerFor,
    limit: vi.fn(opts.limit ?? (async () => {})),
  };
  const lines: string[] = [];
  const sink = (l: string) => lines.push(l);
  const routes = {
    connect: handler({ route: 'snaptrade.connect', methods: ['POST'], sink }, createConnectHandler(deps)),
    connections: handler({ route: 'snaptrade.connections', methods: ['GET'], sink }, createConnectionsHandler(deps)),
    remove: handler({ route: 'snaptrade.connections.delete', methods: ['DELETE'], sink }, createDeleteConnectionHandler(deps)),
  };
  const call = async (route: keyof typeof routes, init: { path?: string; method?: string; body?: string; token?: string | null } = {}) => {
    const headers: Record<string, string> = {};
    const token = init.token === undefined ? 'good-token' : init.token;
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    const res = await routes[route](new Request(`https://drift.example.test${init.path ?? '/api/v1/snaptrade/connect'}`, {
      method: init.method ?? 'POST', headers, body: init.body,
    }));
    return { status: res.status, body: await res.json(), log: lines[lines.length - 1] };
  };
  return { api, db, writer, writerFor, deps, call, lines };
}

describe('every linking route is gated', () => {
  const cases = [
    ['connect', { method: 'POST', path: '/api/v1/snaptrade/connect' }],
    ['connections', { method: 'GET', path: '/api/v1/snaptrade/connections' }],
    ['remove', { method: 'DELETE', path: `/api/v1/snaptrade/connections/${LOGIN}` }],
  ] as const;

  it.each(cases)('%s: 401 without a token', async (route, init) => {
    const { call, api } = setup();
    expect((await call(route, { ...init, token: null })).body).toEqual({ error: 'auth_missing' });
    expect(api.connectUrl).not.toHaveBeenCalled();
  });

  it.each(cases)('%s: 401 with a bad token', async (route, init) => {
    const { call } = setup();
    expect((await call(route, { ...init, token: 'forged' })).status).toBe(401);
  });

  it.each(cases)('%s: 403 linking_unavailable when linking is off (previews)', async (route, init) => {
    const { call, db, api } = setup({ mode: null });
    const res = await call(route, init);
    expect(res).toMatchObject({ status: 403, body: { error: 'linking_unavailable' } });
    expect(db.ownLogins).not.toHaveBeenCalled();
    expect(api.deleteConnection).not.toHaveBeenCalled();
  });

  it.each(cases)('%s: 403 mfa_required, before any SnapTrade call, when the second sign-in step is owed', async (route, init) => {
    const { call, api, writer } = setup({ db: { requireSession: vi.fn(async () => { throw dbError({ code: '42501', message: 'mfa_required' }); }) } });
    expect(await call(route, init)).toMatchObject({ status: 403, body: { error: 'mfa_required' } });
    expect(api.connectUrl).not.toHaveBeenCalled();
    expect(api.deleteConnection).not.toHaveBeenCalled();
    expect(writer.deleteLogin).not.toHaveBeenCalled();
  });

  it.each(cases)('%s: 401 session_ended, before any SnapTrade call, when the session was signed out or revoked', async (route, init) => {
    const { call, api, writer } = setup({ db: { requireSession: vi.fn(async () => { throw dbError({ code: '42501', message: 'not_authenticated' }); }) } });
    expect(await call(route, init)).toMatchObject({ status: 401, body: { error: 'session_ended' } });
    expect(api.connectUrl).not.toHaveBeenCalled();
    expect(api.deleteConnection).not.toHaveBeenCalled();
    expect(writer.deleteLogin).not.toHaveBeenCalled();
  });

  it.each(cases)('%s: 401 if the database sees a different user', async (route, init) => {
    const { call } = setup({ db: { requireSession: vi.fn(async () => OTHER) } });
    expect((await call(route, init)).status).toBe(401);
  });

  it.each(cases)('%s: 403 linking_unavailable for anyone but the personal-key owner', async (route, init) => {
    const { call } = setup({ user: OTHER });
    expect((await call(route, init)).body).toEqual({ error: 'linking_unavailable' });
  });
});

describe('per-user rate limits on the routes that call SnapTrade', () => {
  const limited = [
    ['connect', { method: 'POST', path: '/api/v1/snaptrade/connect' }, LINKING_RATE_RULES.connect],
    ['connect', { method: 'POST', path: '/api/v1/snaptrade/connect', body: JSON.stringify({ reconnect: LOGIN }) }, LINKING_RATE_RULES.connect],
    ['remove', { method: 'DELETE', path: `/api/v1/snaptrade/connections/${LOGIN}` }, LINKING_RATE_RULES.remove],
  ] as const;

  it.each(limited)('%s: limited by the verified user ID', async (route, init, rule) => {
    const { call, deps } = setup();
    expect((await call(route, init)).status).toBe(200);
    expect(deps.limit).toHaveBeenCalledWith(OWNER, rule);
  });

  it.each(limited)('%s: 429 rate_limited before any SnapTrade or database write', async (route, init) => {
    const { call, api, db, writer } = setup({ limit: async () => { throw new HttpError(429, 'rate_limited'); } });
    expect(await call(route, init)).toMatchObject({ status: 429, body: { error: 'rate_limited' } });
    expect(api.connectUrl).not.toHaveBeenCalled();
    expect(api.listConnections).not.toHaveBeenCalled();
    expect(api.deleteConnection).not.toHaveBeenCalled();
    expect(db.ownsLogin).not.toHaveBeenCalled();
    expect(writer.deleteLogin).not.toHaveBeenCalled();
  });

  it.each(limited)('%s: a limit that cannot be checked fails closed', async (route, init) => {
    const { call, api } = setup({ limit: async () => { throw new HttpError(503, 'rate_limit_unavailable'); } });
    expect(await call(route, init)).toMatchObject({ status: 503, body: { error: 'rate_limit_unavailable' } });
    expect(api.connectUrl).not.toHaveBeenCalled();
    expect(api.deleteConnection).not.toHaveBeenCalled();
  });

  it.each(limited)('%s: callers who are not let in spend no budget', async (route, init) => {
    for (const s of [setup({ mode: null }), setup({ user: OTHER }), setup({ db: { requireSession: vi.fn(async () => { throw dbError({ code: '42501', message: 'mfa_required' }); }) } })]) {
      expect((await s.call(route, init)).status).toBe(403);
      expect(s.deps.limit).not.toHaveBeenCalled();
    }
    const s = setup();
    expect((await s.call(route, { ...init, token: 'forged' })).status).toBe(401);
    expect(s.deps.limit).not.toHaveBeenCalled();
  });

  it('the connection list (database only) is not limited', async () => {
    const { call, deps } = setup();
    await call('connections', { method: 'GET', path: '/api/v1/snaptrade/connections' });
    expect(deps.limit).not.toHaveBeenCalled();
  });

  it('the limits are the ones documented', () => {
    expect(LINKING_RATE_RULES).toEqual({
      connect: { route: 'snaptrade.connect', windowSeconds: 600, max: 10 },
      remove: { route: 'snaptrade.connections.delete', windowSeconds: 600, max: 20 },
      sync: { route: 'snaptrade.sync', windowSeconds: 3600, max: 30 },
    });
  });
});

describe('POST /api/v1/snaptrade/connect', () => {
  it('returns a portal URL that comes back to this deployment', async () => {
    const { call, api } = setup();
    const res = await call('connect');
    expect(res).toMatchObject({ status: 200, body: { url: 'https://portal.example.test/x' } });
    expect(api.connectUrl).toHaveBeenCalledWith({
      reconnect: undefined,
      customRedirect: `https://drift.example.test${RETURN_PATH}`,
    });
  });

  it('never logs the portal URL', async () => {
    const { call } = setup();
    const { log } = await call('connect');
    expect(log).not.toContain('portal.example.test');
  });

  it('reconnects one of the caller\'s logins', async () => {
    const { call, api } = setup();
    const res = await call('connect', { body: JSON.stringify({ reconnect: LOGIN }) });
    expect(res.status).toBe(200);
    expect((api.connectUrl as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({ reconnect: LOGIN });
  });

  it('404 for a reconnect of a login that is not the caller\'s', async () => {
    const { call, api } = setup();
    const res = await call('connect', { body: JSON.stringify({ reconnect: 'someone-elses-login' }) });
    expect(res).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(api.connectUrl).not.toHaveBeenCalled();
  });

  it.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['reconnect not a string', JSON.stringify({ reconnect: 5 })],
    ['reconnect with a slash', JSON.stringify({ reconnect: '../x' })],
    ['too long', JSON.stringify({ reconnect: 'a'.repeat(2000) })],
  ])('400 invalid_request: %s', async (_n, body) => {
    const { call } = setup();
    expect((await call('connect', { body })).body).toEqual({ error: 'invalid_request' });
  });

  it('a SnapTrade outage is a 502 with a fixed code', async () => {
    const { call } = setup({ api: { connectUrl: vi.fn(async () => { throw new HttpError(502, 'snaptrade_unavailable'); }) } });
    expect(await call('connect')).toMatchObject({ status: 502, body: { error: 'snaptrade_unavailable' } });
  });
});

describe('GET /api/v1/snaptrade/connections', () => {
  it('lists the caller\'s logins: status and counts, no account names or numbers', async () => {
    const { call, db } = setup({ db: { ownLogins: vi.fn(async () => [login({ status: 'needs_reauth' })]) } });
    const res = await call('connections', { method: 'GET', path: '/api/v1/snaptrade/connections' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ connections: [login({ status: 'needs_reauth' })] });
    expect(db.ownLogins).toHaveBeenCalledWith(OWNER);
  });
});

describe('DELETE /api/v1/snaptrade/connections/:id', () => {
  const path = `/api/v1/snaptrade/connections/${LOGIN}`;

  it('removes at SnapTrade first, then in the database', async () => {
    const order: string[] = [];
    const { call } = setup({
      api: { deleteConnection: vi.fn(async () => { order.push('snaptrade'); return true; }) },
      writer: { deleteLogin: vi.fn(async () => { order.push('db'); return true; }) },
    });
    const res = await call('remove', { method: 'DELETE', path });
    expect(res).toMatchObject({ status: 200, body: { ok: true, removed: true } });
    expect(order).toEqual(['snaptrade', 'db']);
  });

  it('is idempotent: gone at SnapTrade and in the database still answers 200', async () => {
    const { call } = setup({
      api: { deleteConnection: vi.fn(async () => false) },
      writer: { deleteLogin: vi.fn(async () => false) },
    });
    expect(await call('remove', { method: 'DELETE', path })).toMatchObject({ status: 200, body: { ok: true, removed: false } });
  });

  it('a connection stored as the caller\'s is removed without asking SnapTrade for its list', async () => {
    const { call, api, db } = setup();
    expect((await call('remove', { method: 'DELETE', path })).body).toEqual({ ok: true, removed: true });
    expect(db.ownsLogin).toHaveBeenCalledWith(OWNER, LOGIN);
    expect(api.listConnections).not.toHaveBeenCalled();
    expect(api.deleteConnection).toHaveBeenCalledWith(LOGIN);
  });

  it('a connection never synced is removed when SnapTrade lists it for the caller, and the removal recorded so a late sync cannot store it', async () => {
    const { call, writer, writerFor, api } = setup({
      db: { ownsLogin: vi.fn(async () => false) },
      api: { listConnections: vi.fn(async () => [{ id: 'other-login' }, { id: LOGIN }]) },
      writer: { deleteLogin: vi.fn(async () => false) },
    });
    expect((await call('remove', { method: 'DELETE', path })).body).toEqual({ ok: true, removed: true });
    expect(api.listConnections).toHaveBeenCalledTimes(1);
    expect(api.deleteConnection).toHaveBeenCalledWith(LOGIN);
    expect(writer.deleteLogin).toHaveBeenCalledWith(LOGIN);
    expect(writerFor).toHaveBeenCalledWith(OWNER);
  });

  it('a connection that is neither stored as the caller\'s nor listed for them is never deleted, and the answer does not say so', async () => {
    const { call, writer, api } = setup({
      db: { ownsLogin: vi.fn(async () => false) },
      api: { listConnections: vi.fn(async () => [{ id: 'other-login' }]) },
    });
    const res = await call('remove', { method: 'DELETE', path });
    // The same answer as an already-removed connection of the caller's.
    expect(res).toMatchObject({ status: 200, body: { ok: true, removed: false } });
    expect(api.deleteConnection).not.toHaveBeenCalled();
    expect(writer.deleteLogin).not.toHaveBeenCalled();
  });

  it('an unsynced connection whose database record failed is finished on retry while SnapTrade still lists it', async () => {
    let down = true;
    const { call, writer, api } = setup({
      db: { ownsLogin: vi.fn(async () => false) },
      api: { listConnections: vi.fn(async () => [{ id: LOGIN }]), deleteConnection: vi.fn(async () => down) },
      writer: { deleteLogin: vi.fn(async () => { if (down) throw new HttpError(503, 'db_unavailable'); return false; }) },
    });
    expect((await call('remove', { method: 'DELETE', path })).status).toBe(503);
    down = false;
    expect(await call('remove', { method: 'DELETE', path })).toMatchObject({ status: 200, body: { ok: true } });
    expect(api.deleteConnection).toHaveBeenCalledTimes(2);
    expect(writer.deleteLogin).toHaveBeenCalledTimes(2);
  });

  it('a failed ownership check deletes nothing', async () => {
    const { call, api } = setup({
      db: { ownsLogin: vi.fn(async () => false) },
      api: { listConnections: vi.fn(async () => { throw new HttpError(502, 'snaptrade_unavailable'); }) },
    });
    expect(await call('remove', { method: 'DELETE', path })).toMatchObject({ status: 502, body: { error: 'snaptrade_unavailable' } });
    expect(api.deleteConnection).not.toHaveBeenCalled();
  });

  it('SnapTrade ok, database down: 503, and a retry finishes', async () => {
    let down = true;
    const { call } = setup({
      api: { deleteConnection: vi.fn(async () => down) },
      writer: { deleteLogin: vi.fn(async () => { if (down) throw new HttpError(503, 'db_unavailable'); return true; }) },
    });
    expect((await call('remove', { method: 'DELETE', path })).status).toBe(503);
    down = false;
    expect(await call('remove', { method: 'DELETE', path })).toMatchObject({ status: 200, body: { removed: true } });
  });

  it('a SnapTrade failure leaves the database untouched (retry later)', async () => {
    const { call, writer } = setup({ api: { deleteConnection: vi.fn(async () => { throw new HttpError(503, 'snaptrade_rate_limited'); }) } });
    expect((await call('remove', { method: 'DELETE', path })).status).toBe(503);
    expect(writer.deleteLogin).not.toHaveBeenCalled();
  });

  it.each([
    '/api/v1/snaptrade/connections/',
    '/api/v1/snaptrade/connections/a%2Fb',
    `/api/v1/snaptrade/connections/${'0A1B2C3D-0000-4000-8000-000000000001'}`,
    '/api/v1/snaptrade/connections/%E0%A4%A',
    `/api/v1/snaptrade/connections/${'x'.repeat(65)}`,
  ])('400 for a bad id: %s', path => {
    const r = new Request(`https://drift.example.test${path}`, { method: 'DELETE' });
    expect(() => connectionIdFrom(r)).toThrow(HttpError);
  });
});

// ─── The caller-scoped database adapter ──────────────────────────────────────

describe('supabaseLinkingDb', () => {
  it('ownLogins filters to the caller and reports the oldest sync (null if any account never synced)', async () => {
    const eqs: [string, unknown][] = [];
    const rows = [
      { id: 'l1', institution: 'A', status: 'ok', created_at: 't0', linked_accounts: [{ last_synced_at: '2026-12-01T02:00:00Z' }, { last_synced_at: '2026-12-01T01:00:00Z' }] },
      { id: 'l2', institution: 'B', status: 'ok', created_at: 't1', linked_accounts: [{ last_synced_at: '2026-12-01T02:00:00Z' }, { last_synced_at: null }] },
      { id: 'l3', institution: 'C', status: 'error', created_at: 't2', linked_accounts: [] },
    ];
    const builder = {
      select: () => builder,
      eq: (col: string, v: unknown) => { eqs.push([col, v]); return builder; },
      order: async () => ({ data: rows, error: null }),
    };
    const client = { from: () => builder } as unknown as Parameters<typeof supabaseLinkingDb>[0];
    const out = await supabaseLinkingDb(client).ownLogins(OWNER);
    expect(eqs).toEqual([['user_id', OWNER]]);
    expect(out.map(l => [l.id, l.accounts, l.last_synced_at])).toEqual([
      ['l1', 2, '2026-12-01T01:00:00Z'],
      ['l2', 2, null],
      ['l3', 0, null],
    ]);
  });

  it('ownsLogin filters by login and caller', async () => {
    const eqs: [string, unknown][] = [];
    const builder = {
      select: () => builder,
      eq: (col: string, v: unknown) => { eqs.push([col, v]); return builder; },
      maybeSingle: async () => ({ data: null, error: null }),
    };
    const client = { from: () => builder } as unknown as Parameters<typeof supabaseLinkingDb>[0];
    expect(await supabaseLinkingDb(client).ownsLogin(OWNER, LOGIN)).toBe(false);
    expect(eqs).toEqual([['id', LOGIN], ['user_id', OWNER]]);
  });

  it('requireSession maps mfa_required', async () => {
    const rpc = vi.fn(async (_fn: string) => ({ data: null, error: { code: '42501', message: 'mfa_required' } }));
    const client = { rpc } as unknown as Parameters<typeof supabaseLinkingDb>[0];
    expect(await httpCode(supabaseLinkingDb(client).requireSession())).toBe('403 mfa_required');
    expect(rpc).toHaveBeenCalledWith('require_session');
  });

  it('requireSession maps a dead session to 401 session_ended', async () => {
    const rpc = vi.fn(async (_fn: string) => ({ data: null, error: { code: '42501', message: 'not_authenticated' } }));
    const client = { rpc } as unknown as Parameters<typeof supabaseLinkingDb>[0];
    expect(await httpCode(supabaseLinkingDb(client).requireSession())).toBe('401 session_ended');
  });
});

describe('brokerageWriter', () => {
  it('always sends the bound user, and only the stored columns', async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const w = brokerageWriter(OWNER, async (fn, args) => {
      calls.push([fn, args]);
      return { data: fn === 'upsert_brokerage_data' ? { login_ids: ['l1'], account_ids: ['a1'], missing: 2, removing: ['r1'], overdue: [] } : true, error: null };
    });
    const account = { id: 'a1', login_id: LOGIN, institution: 'A', name: null, account_type: null, mask: null, last_synced_at: 'x', p_user_id: OTHER };
    expect(await w.upsert([], [account], 't')).toEqual({ loginIds: ['l1'], accountIds: ['a1'], missing: 2, removing: ['r1'], overdue: [] });
    expect(calls[0][1].p_listed_at).toBe('t');
    expect(await w.replaceHoldings('a1', [], '2026-12-01T00:00:00Z', false)).toBe(true);
    expect(await w.deleteLogin(LOGIN)).toBe(true);
    await w.finishSync(7, 'partial', 1, 6, 'time_budget');
    expect(calls.map(([fn, a]) => [fn, a.p_user_id])).toEqual([
      ['upsert_brokerage_data', OWNER], ['replace_holdings', OWNER], ['delete_brokerage_login', OWNER], ['finish_sync', OWNER],
    ]);
    expect(calls[3][1]).toEqual({
      p_user_id: OWNER, p_run_id: 7, p_status: 'partial', p_accounts_synced: 1, p_snaptrade_calls: 6, p_error_code: 'time_budget',
    });
    expect(calls[1][1].p_complete).toBe(false);
    expect(calls[0][1].p_accounts).toEqual([{ id: 'a1', login_id: LOGIN, institution: 'A', name: null, account_type: null, mask: null }]);
  });

  it.each([
    ['42501', 'forbidden', '403 forbidden'],
    ['42501', 'not_authenticated', '401 session_ended'],
    ['42501', 'new row violates row-level security policy for table "x"', '403 forbidden'],
    ['42501', 'permission denied for function replace_holdings', '503 db_unavailable'],
    ['42501', undefined, '503 db_unavailable'],
    ['22023', 'x', '400 invalid_request'], ['22007', 'x', '400 invalid_request'], ['08006', 'x', '503 db_unavailable'],
    ['P0001', 'sync_cooldown', '429 sync_cooldown'], ['P0001', 'something else', '503 db_unavailable'],
  ])('maps database error %s %s to %s', async (code, message, expected) => {
    const w = brokerageWriter(OWNER, async () => ({ data: null, error: { code, message } }));
    expect(await httpCode(w.deleteLogin(LOGIN))).toBe(expected);
  });
});

describe('brokerageWriter.replaceHoldings', () => {
  it.each([[null, false], [0, true], [3, true]])('database answer %j: written is %j', async (data, written) => {
    const w = brokerageWriter(OWNER, async () => ({ data, error: null }));
    expect(await w.replaceHoldings('a1', [], '2026-12-01T00:00:00Z', true)).toBe(written);
  });
});

describe('linkingContext', () => {
  it('records the verified caller for the log line', async () => {
    const { deps } = setup();
    const ids: string[] = [];
    const ctx = { requestId: 'r', route: 'x', setUserId: (id: string) => ids.push(id), setErrorCode: () => {} };
    const req = new Request('https://drift.example.test/', { headers: { Authorization: 'Bearer good-token' } });
    const link = await linkingContext(req, ctx, deps);
    expect(link.userId).toBe(OWNER);
    expect(ids).toEqual([OWNER]);
  });
});
