// DELETE /api/v1/me and the daily deletion retry (spec-account-linking §5.8, §6.4).
// Synthetic data only; the database and SnapTrade are in-memory fakes.

import { describe, expect, it, vi } from 'vitest';
import type { DeletionStore } from '../_lib/deletion.js';
import { HttpError } from '../_lib/errors.js';
import { handler } from '../_lib/handler.js';
import type { SnapTradeApi } from '../_lib/snaptrade.js';
import { createDeletionCronHandler } from '../_lib/cron/deletions.js';
import { createDeleteMeHandler, type Blocker, type MeDeps } from '../v1/me.js';

const OWNER = 'a0000000-0000-4000-8000-000000000001';
const MEMBER = 'a0000000-0000-4000-8000-000000000002';
const TOKENS: Record<string, string> = { 'owner-token': OWNER, 'member-token': MEMBER };

/** A fake database: a profile exists until the auth user is deleted. */
function fakeWorld(opts: { blockers?: Blocker[]; blockedInDb?: boolean; snaptradeUser?: boolean } = {}) {
  const profiles = new Set([OWNER, MEMBER]);
  const requests = new Map<string, { attempts: number; lastError: string | null }>();
  const prepared: string[] = [];
  const store: DeletionStore = {
    record: vi.fn(async userId => {
      if (!requests.has(userId)) requests.set(userId, { attempts: 0, lastError: null });
    }),
    fail: vi.fn(async (userId, code) => {
      const r = requests.get(userId);
      if (r) { r.attempts++; r.lastError = code; }
    }),
    hasSnapTradeUser: vi.fn(async () => opts.snaptradeUser ?? false),
    prepare: vi.fn(async userId => {
      if (opts.blockedInDb) throw new HttpError(409, 'deletion_blocked');
      prepared.push(userId);
    }),
    deleteAuthUser: vi.fn(async userId => {
      profiles.delete(userId);
      requests.delete(userId); // cascades
    }),
    pending: vi.fn(async limit => [...requests.keys()].slice(0, limit)),
  };
  return { profiles, requests, prepared, store };
}

function fakeSnapTrade(opts: { failList?: boolean; failDelete?: boolean } = {}) {
  const connections = new Set(['conn-1', 'conn-2']);
  const api = {
    listConnections: vi.fn(async () => {
      if (opts.failList) throw new HttpError(502, 'snaptrade_unavailable');
      return [...connections].map(id => ({ id }));
    }),
    deleteConnection: vi.fn(async (id: string) => {
      if (opts.failDelete) throw new HttpError(502, 'snaptrade_unavailable');
      return connections.delete(id);
    }),
  } as unknown as SnapTradeApi;
  return { connections, api };
}

function setup(o: {
  blockers?: Blocker[]; blockedInDb?: boolean; snaptradeUser?: boolean;
  failList?: boolean; failDelete?: boolean; mode?: 'personal' | null; mfaOwed?: boolean;
} = {}) {
  const world = fakeWorld(o);
  const st = fakeSnapTrade(o);
  const deps: MeDeps = {
    verifyToken: async token => {
      if (!(token in TOKENS)) throw new HttpError(401, 'auth_invalid');
      return { userId: TOKENS[token] };
    },
    db: token => ({
      requireSession: async () => {
        if (o.mfaOwed) throw new HttpError(403, 'mfa_required');
        return TOKENS[token];
      },
      deletionBlockers: async () => o.blockers ?? [],
    }),
    limit: vi.fn(async () => {}),
    mode: () => ('mode' in o ? o.mode ?? null : 'personal'),
    personalOwner: () => OWNER,
    api: () => st.api,
    store: () => world.store,
  };
  const lines: string[] = [];
  const route = handler({ route: 'me.delete', methods: ['DELETE'], sink: l => lines.push(l) }, createDeleteMeHandler(deps));
  const del = (token?: string) => route(new Request('https://drift.test/api/v1/me', {
    method: 'DELETE',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }));
  return { ...world, ...st, deps, del, lines };
}

describe('DELETE /api/v1/me', () => {
  it('needs a token and a live session', async () => {
    const s = setup();
    expect((await s.del()).status).toBe(401);
    expect((await s.del('nope')).status).toBe(401);
    const mfa = setup({ mfaOwed: true });
    const res = await mfa.del('owner-token');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'mfa_required' });
    expect(mfa.store.record).not.toHaveBeenCalled();
  });

  it('deletes the owner: SnapTrade connections first, then households, then the auth user', async () => {
    const s = setup();
    const res = await s.del('owner-token');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(s.connections.size).toBe(0);
    expect(s.prepared).toEqual([OWNER]);
    expect(s.profiles.has(OWNER)).toBe(false);
    expect(s.requests.size).toBe(0);
    const order = [
      vi.mocked(s.api.deleteConnection).mock.invocationCallOrder[0],
      vi.mocked(s.store.prepare).mock.invocationCallOrder[0],
      vi.mocked(s.store.deleteAuthUser).mock.invocationCallOrder[0],
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('a member who is not the key owner never touches SnapTrade', async () => {
    const s = setup();
    expect((await s.del('member-token')).status).toBe(200);
    expect(s.api.listConnections).not.toHaveBeenCalled();
    expect(s.connections.size).toBe(2);
    expect(s.profiles.has(MEMBER)).toBe(false);
    expect(s.profiles.has(OWNER)).toBe(true);
  });

  it('with linking off, deletes without calling SnapTrade', async () => {
    const s = setup({ mode: null });
    expect((await s.del('owner-token')).status).toBe(200);
    expect(s.api.listConnections).not.toHaveBeenCalled();
  });

  it('a forced SnapTrade failure leaves the profile intact and retryable', async () => {
    for (const failure of [{ failList: true }, { failDelete: true }]) {
      const s = setup(failure);
      const res = await s.del('owner-token');
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'snaptrade_unavailable' });
      expect(s.store.prepare).not.toHaveBeenCalled();
      expect(s.store.deleteAuthUser).not.toHaveBeenCalled();
      expect(s.profiles.has(OWNER)).toBe(true);
      expect(s.requests.get(OWNER)).toEqual({ attempts: 1, lastError: 'snaptrade_unavailable' });
      expect(s.lines.join('\n')).not.toMatch(/conn-/);
    }
  });

  it('a retry after a SnapTrade failure finishes the job (idempotent)', async () => {
    let failing = true;
    const s = setup();
    const del = vi.mocked(s.api.deleteConnection);
    const real = del.getMockImplementation()!;
    del.mockImplementation(async id => {
      if (failing && id === 'conn-2') throw new HttpError(502, 'snaptrade_unavailable');
      return real(id);
    });
    expect((await s.del('owner-token')).status).toBe(502);
    expect(s.connections).toEqual(new Set(['conn-2']));
    expect(s.profiles.has(OWNER)).toBe(true);
    failing = false;
    expect((await s.del('owner-token')).status).toBe(200);
    expect(s.connections.size).toBe(0);
    expect(s.profiles.has(OWNER)).toBe(false);
  });

  it('is blocked, deleting nothing, while the caller solely owns a shared household', async () => {
    const blockers = [{ householdId: 'b0000000-0000-4000-8000-000000000001', name: 'Shared' }];
    const s = setup({ blockers });
    const res = await s.del('owner-token');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'deletion_blocked', households: blockers });
    expect(s.store.record).not.toHaveBeenCalled();
    expect(s.api.listConnections).not.toHaveBeenCalled();
    expect(s.profiles.has(OWNER)).toBe(true);
  });

  it('a block that appears in the database keeps the profile and records the code', async () => {
    const s = setup({ blockedInDb: true });
    expect((await s.del('member-token')).status).toBe(409);
    expect(s.profiles.has(MEMBER)).toBe(true);
    expect(s.requests.get(MEMBER)?.lastError).toBe('deletion_blocked');
  });

  it('refuses a Commercial-mode SnapTrade user it cannot delete yet', async () => {
    const s = setup({ snaptradeUser: true });
    const res = await s.del('member-token');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'snaptrade_user_unsupported' });
    expect(s.profiles.has(MEMBER)).toBe(true);
  });

  it('is rate-limited per user', async () => {
    const s = setup();
    vi.mocked(s.deps.limit).mockRejectedValueOnce(new HttpError(429, 'rate_limited'));
    expect((await s.del('owner-token')).status).toBe(429);
    expect(s.profiles.has(OWNER)).toBe(true);
  });

  it('accepts only DELETE', async () => {
    const s = setup();
    const route = handler({ route: 'me.delete', methods: ['DELETE'], sink: () => {} }, createDeleteMeHandler(s.deps));
    expect((await route(new Request('https://drift.test/api/v1/me', { method: 'GET' }))).status).toBe(405);
  });
});

describe('cron/deletions', () => {
  function cron(s: ReturnType<typeof setup>, secret: string | undefined = 'cron-secret') {
    const route = handler({ route: 'cron.deletions', methods: ['GET', 'POST'], sink: () => {} },
      createDeletionCronHandler({ ...s.deps, cronSecret: () => secret }));
    return (token?: string) => route(new Request('https://drift.test/api/v1/cron/deletions', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }));
  }

  it('needs the cron secret', async () => {
    const s = setup();
    expect((await cron(s)()).status).toBe(401);
    expect((await cron(s)('wrong')).status).toBe(401);
    expect((await cron(s, undefined)('')).status).toBe(401);
  });

  it('retries a deletion that failed at SnapTrade, and reports counts only', async () => {
    const s = setup({ failList: true });
    await s.del('owner-token');
    expect(s.profiles.has(OWNER)).toBe(true);

    let res = await cron(s)('cron-secret');
    expect(await res.json()).toEqual({ ok: false, pending: 1, deleted: 0, failed: 1, errors: { snaptrade_unavailable: 1 } });
    expect(s.requests.get(OWNER)?.attempts).toBe(2);

    vi.mocked(s.api.listConnections).mockResolvedValue([]);
    res = await cron(s)('cron-secret');
    const body = await res.json();
    expect(body).toEqual({ ok: true, pending: 1, deleted: 1, failed: 0, errors: {} });
    expect(JSON.stringify(body)).not.toContain(OWNER);
    expect(s.profiles.has(OWNER)).toBe(false);

    res = await cron(s)('cron-secret');
    expect(await res.json()).toEqual({ ok: true, pending: 0, deleted: 0, failed: 0, errors: {} });
  });
});
