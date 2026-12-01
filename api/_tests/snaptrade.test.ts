// api/v1/snaptrade/* foundation (#286): linking access, the SDK wrapper, commercial
// credentials, and the connect / connections routes, with SnapTrade mocked.
// Synthetic IDs only.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdkCalls: { method: string; args: Record<string, unknown> }[] = [];
const sdkBehaviour: { fail?: unknown; data?: unknown } = {};

vi.mock('snaptrade-typescript-sdk', () => {
  const respond = (method: string) => async (args: Record<string, unknown>) => {
    sdkCalls.push({ method, args });
    if (sdkBehaviour.fail !== undefined) throw sdkBehaviour.fail;
    return { data: sdkBehaviour.data };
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
    constructor(readonly config: unknown) {}
  }
  const SnaptradeAuth = {
    personalApiKey: (p: object) => ({ mode: 'personalApiKey', ...p }),
    commercialApiKey: (p: object) => ({ mode: 'commercialApiKey', ...p }),
  };
  return { Snaptrade, SnaptradeAuth };
});

import { HttpError } from '../_lib/errors.js';
import { handler } from '../_lib/handler.js';
import { linkingContext, supabaseLinkingDb, type LinkingDb, type LinkingDeps, type LoginSummary } from '../_lib/linking.js';
import {
  createSnapTradeApi,
  requireLinkingAccess,
  snapTradeHttpError,
  snaptradeMode,
  type SnapTradeApi,
} from '../_lib/snaptrade.js';
import { snapTradeCreds, type SnapTradeUserRow, type SnapTradeUserStore } from '../_lib/snaptradeUsers.js';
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

  it('reads personal and commercial, case-insensitively', () => {
    process.env.SNAPTRADE_MODE = 'Personal';
    expect(snaptradeMode()).toBe('personal');
    process.env.SNAPTRADE_MODE = 'commercial';
    expect(snaptradeMode()).toBe('commercial');
  });

  it('rejects anything else as a configuration error', async () => {
    process.env.SNAPTRADE_MODE = 'sandbox';
    expect(await httpCode(() => snaptradeMode())).toBe('500 config_invalid');
  });
});

describe('requireLinkingAccess', () => {
  it.each([
    ['linking off', OWNER, null, OWNER, '403 linking_unavailable'],
    ['personal, not the owner', OTHER, 'personal', OWNER, '403 linking_unavailable'],
    ['personal, no owner configured', OWNER, 'personal', undefined, '403 linking_unavailable'],
    ['personal, the owner', OWNER, 'personal', OWNER, 'ok'],
    ['commercial, anyone signed in', OTHER, 'commercial', undefined, 'ok'],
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

  it('personal mode: read-only portal link, no user credentials sent', async () => {
    sdkBehaviour.data = { redirectURI: 'https://portal.example.test/abc' };
    const url = await createSnapTradeApi('personal').connectUrl(null, {
      customRedirect: 'https://drift.example.test/?linked=1',
    });
    expect(url).toBe('https://portal.example.test/abc');
    expect(sdkCalls).toEqual([{
      method: 'loginSnapTradeUser',
      args: { connectionType: 'read', customRedirect: 'https://drift.example.test/?linked=1' },
    }]);
  });

  it('commercial mode: sends the user credentials; reconnect passes through', async () => {
    sdkBehaviour.data = { redirectURI: 'https://portal.example.test/abc' };
    await createSnapTradeApi('commercial').connectUrl({ userId: 'u1', userSecret: 's1' }, { reconnect: LOGIN });
    expect(sdkCalls[0].args).toEqual({ userId: 'u1', userSecret: 's1', connectionType: 'read', reconnect: LOGIN });
  });

  it('commercial mode without credentials is a server error, not an unauthenticated call', async () => {
    expect(await httpCode(createSnapTradeApi('commercial').listAccounts(null))).toBe('500 snaptrade_user_missing');
    expect(sdkCalls).toEqual([]);
  });

  it('rejects a portal response without an https URL', async () => {
    sdkBehaviour.data = { redirectURI: 'javascript:alert(1)' };
    expect(await httpCode(createSnapTradeApi('personal').connectUrl(null))).toBe('502 snaptrade_unavailable');
  });

  it('passes the account ID to positions and balances; non-arrays become []', async () => {
    const api = createSnapTradeApi('personal');
    sdkBehaviour.data = { results: [] };
    expect(await api.positions(null, 'acct-1')).toEqual({ results: [] });
    sdkBehaviour.data = null;
    expect(await api.balances(null, 'acct-1')).toEqual([]);
    expect(sdkCalls.map(c => c.args)).toEqual([{ accountId: 'acct-1' }, { accountId: 'acct-1' }]);
  });

  it('deleteConnection: true when removed, false when SnapTrade has no such connection', async () => {
    const api = createSnapTradeApi('personal');
    expect(await api.deleteConnection(null, LOGIN)).toBe(true);
    expect(sdkCalls[0].args).toEqual({ connectionId: LOGIN });
    sdkBehaviour.fail = { status: 404 };
    expect(await api.deleteConnection(null, LOGIN)).toBe(false);
  });

  it('needs the keys only when a call is made', async () => {
    delete process.env.SNAPTRADE_CLIENT_ID;
    const api = createSnapTradeApi('personal');
    expect(await httpCode(api.listConnections(null))).toMatch(/^other: .*SNAPTRADE_CLIENT_ID/);
  });

  it('SnapTrade failures become fixed codes, without SnapTrade text or request config', async () => {
    const leaky = Object.assign(new Error('Request failed: consumerKey=test-consumer-key'), {
      response: { status: 500, config: { headers: { Signature: 'sig' } } },
    });
    sdkBehaviour.fail = leaky;
    const err = (await createSnapTradeApi('personal').listAccounts(null).catch(e => e)) as HttpError;
    expect(err).toBeInstanceOf(HttpError);
    expect(err.code).toBe('snaptrade_unavailable');
    expect(err.message).not.toMatch(/consumer|sig/i);
  });

  it.each([
    [{ status: 429 }, '503 snaptrade_rate_limited'],
    [{ response: { status: 401 } }, '502 snaptrade_auth_failed'],
    [{ status: 403 }, '502 snaptrade_auth_failed'],
    [new Error('socket hang up'), '502 snaptrade_unavailable'],
  ])('maps %j to %s', (err, expected) => {
    const e = snapTradeHttpError(err);
    expect(`${e.status} ${e.code}`).toBe(expected);
  });
});

// ─── Commercial credentials ──────────────────────────────────────────────────

function memoryStore(initial: Record<string, SnapTradeUserRow> = {}): SnapTradeUserStore & { rows: Record<string, SnapTradeUserRow>; touched: string[] } {
  const rows = { ...initial };
  const touched: string[] = [];
  return {
    rows,
    touched,
    async get(userId) { return rows[userId] ?? null; },
    async insert(userId, row) {
      if (rows[userId]) return false;
      rows[userId] = row;
      return true;
    },
    async touch(userId) { touched.push(userId); },
  };
}

const fakeApi = (overrides: Partial<SnapTradeApi> = {}): SnapTradeApi => ({
  connectUrl: vi.fn(async () => 'https://portal.example.test/x'),
  listConnections: vi.fn(async () => []),
  listAccounts: vi.fn(async () => []),
  positions: vi.fn(async () => ({ results: [] })),
  balances: vi.fn(async () => []),
  deleteConnection: vi.fn(async () => true),
  registerUser: vi.fn(async (id: string) => ({ userId: id, userSecret: 'secret-1' })),
  ...overrides,
});

const fakeCrypto = {
  encryptSecret: (p: string, aad: string) => `v1:${Buffer.from(`${aad}|${p}`).toString('base64')}`,
  decryptSecret: (p: string, aad: string) => {
    const [boundTo, secret] = Buffer.from(p.slice(3), 'base64').toString().split('|');
    if (boundTo !== aad) throw new Error('decrypt_failed');
    return secret;
  },
};

describe('snapTradeCreds', () => {
  it('personal mode has no credentials and touches no storage', async () => {
    const store = memoryStore();
    const api = fakeApi();
    expect(await snapTradeCreds('personal', OWNER, api, { create: true, store })).toBeNull();
    expect(api.registerUser).not.toHaveBeenCalled();
  });

  it('commercial: registers a random SnapTrade user once and stores the secret encrypted, bound to the user', async () => {
    const store = memoryStore();
    const api = fakeApi();
    const creds = await snapTradeCreds('commercial', OWNER, api, { create: true, store, ...fakeCrypto });
    const registeredAs = (api.registerUser as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(registeredAs).toMatch(/^drift-[0-9a-f-]{36}$/);
    expect(registeredAs).not.toContain(OWNER);
    expect(creds).toEqual({ userId: registeredAs, userSecret: 'secret-1' });
    expect(store.rows[OWNER].user_secret_enc).not.toContain('secret-1');

    const again = await snapTradeCreds('commercial', OWNER, api, { create: true, store, ...fakeCrypto });
    expect(again).toEqual(creds);
    expect(api.registerUser).toHaveBeenCalledTimes(1);
    expect(store.touched).toEqual([OWNER]);
  });

  it('commercial without a row and without create: 409 snaptrade_not_connected', async () => {
    expect(await httpCode(snapTradeCreds('commercial', OWNER, fakeApi(), { store: memoryStore(), ...fakeCrypto })))
      .toBe('409 snaptrade_not_connected');
  });

  it('commercial: a concurrent connect that stored first wins', async () => {
    const winner = { snaptrade_user_id: 'drift-winner', user_secret_enc: fakeCrypto.encryptSecret('secret-w', OWNER) };
    const store = memoryStore();
    let first = true;
    const racing: SnapTradeUserStore = {
      ...store,
      async get(id) {
        if (first) { first = false; return null; }
        return store.get(id);
      },
      async insert(id) {
        store.rows[id] = winner;
        return false;
      },
    };
    const creds = await snapTradeCreds('commercial', OWNER, fakeApi(), { create: true, store: racing, ...fakeCrypto });
    expect(creds).toEqual({ userId: 'drift-winner', userSecret: 'secret-w' });
  });
});

// ─── Routes ──────────────────────────────────────────────────────────────────

const login = (over: Partial<LoginSummary> = {}): LoginSummary => ({
  id: LOGIN, institution: 'Brokerage A', status: 'ok', created_at: '2026-12-01T00:00:00Z',
  accounts: 2, last_synced_at: '2026-12-01T01:00:00Z', ...over,
});

function setup(opts: { user?: string; mode?: 'personal' | 'commercial' | null; db?: Partial<LinkingDb>; api?: Partial<SnapTradeApi> } = {}) {
  const api = fakeApi(opts.api);
  const db: LinkingDb = {
    ownLogins: vi.fn(async () => [login()]),
    ownsLogin: vi.fn(async (_u: string, id: string) => id === LOGIN),
    deleteLogin: vi.fn(async () => true),
    ...opts.db,
  };
  const creds = vi.fn(async () => null);
  const deps: LinkingDeps = {
    verifyToken: vi.fn(async token => {
      if (token !== 'good-token') throw new HttpError(401, 'auth_invalid');
      return { userId: opts.user ?? OWNER };
    }),
    mode: () => (opts.mode === undefined ? 'personal' : opts.mode),
    personalOwner: () => OWNER,
    api: () => api,
    creds,
    db: () => db,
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
  return { api, db, deps, creds, call, lines };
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

  it.each(cases)('%s: 403 linking_unavailable for anyone but the personal-key owner', async (route, init) => {
    const { call } = setup({ user: OTHER });
    expect((await call(route, init)).body).toEqual({ error: 'linking_unavailable' });
  });
});

describe('POST /api/v1/snaptrade/connect', () => {
  it('returns a portal URL that comes back to this deployment', async () => {
    const { call, api, creds } = setup();
    const res = await call('connect');
    expect(res).toMatchObject({ status: 200, body: { url: 'https://portal.example.test/x' } });
    expect(api.connectUrl).toHaveBeenCalledWith(null, {
      reconnect: undefined,
      customRedirect: `https://drift.example.test${RETURN_PATH}`,
    });
    expect(creds).toHaveBeenCalledWith('personal', OWNER, api, { create: true });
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
    expect((api.connectUrl as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({ reconnect: LOGIN });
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
      db: { deleteLogin: vi.fn(async () => { order.push('db'); return true; }) },
    });
    const res = await call('remove', { method: 'DELETE', path });
    expect(res).toMatchObject({ status: 200, body: { ok: true, removed: true } });
    expect(order).toEqual(['snaptrade', 'db']);
  });

  it('is idempotent: gone at SnapTrade and in the database still answers 200', async () => {
    const { call } = setup({
      api: { deleteConnection: vi.fn(async () => false) },
      db: { ownsLogin: vi.fn(async () => false) },
    });
    expect(await call('remove', { method: 'DELETE', path })).toMatchObject({ status: 200, body: { ok: true, removed: false } });
  });

  it('a connection never synced (not in the database) is removed at SnapTrade only', async () => {
    const { call, db, api } = setup({ db: { ownsLogin: vi.fn(async () => false) } });
    expect((await call('remove', { method: 'DELETE', path })).body).toEqual({ ok: true, removed: true });
    expect(api.deleteConnection).toHaveBeenCalledWith(null, LOGIN);
    expect(db.deleteLogin).not.toHaveBeenCalled();
  });

  it('a SnapTrade failure leaves the database untouched (retry later)', async () => {
    const { call, db } = setup({ api: { deleteConnection: vi.fn(async () => { throw new HttpError(503, 'snaptrade_rate_limited'); }) } });
    expect((await call('remove', { method: 'DELETE', path })).status).toBe(503);
    expect(db.deleteLogin).not.toHaveBeenCalled();
  });

  it.each([
    '/api/v1/snaptrade/connections/',
    '/api/v1/snaptrade/connections/a%2Fb',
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

  it('deleteLogin calls the linker-only RPC and maps errors to fixed codes', async () => {
    const rpc = vi.fn(async () => ({ data: true, error: null }));
    const client = { rpc } as unknown as Parameters<typeof supabaseLinkingDb>[0];
    expect(await supabaseLinkingDb(client).deleteLogin(LOGIN)).toBe(true);
    expect(rpc).toHaveBeenCalledWith('delete_brokerage_login', { p_login_id: LOGIN });

    rpc.mockResolvedValueOnce({ data: null, error: { code: '42501' } } as never);
    expect(await httpCode(supabaseLinkingDb(client).deleteLogin(LOGIN))).toBe('403 forbidden');
    rpc.mockResolvedValueOnce({ data: null, error: { code: '08006' } } as never);
    expect(await httpCode(supabaseLinkingDb(client).deleteLogin(LOGIN))).toBe('503 db_unavailable');
  });
});

describe('linkingContext', () => {
  it('records the verified caller for the log line', async () => {
    const { deps } = setup();
    const ids: string[] = [];
    const ctx = { requestId: 'r', route: 'x', setUserId: (id: string) => ids.push(id), setErrorCode: () => {} };
    const req = new Request('https://drift.example.test/', { headers: { Authorization: 'Bearer good-token' } });
    const link = await linkingContext(req, ctx, deps);
    expect(link.mode).toBe('personal');
    expect(ids).toEqual([OWNER]);
  });
});
