// Synthetic data only.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { connectUrl, fetchLinkedData, linkedDriftAccountIds, listConnections, removeConnection, syncNow } from './linkedApi';

type Row = Record<string, unknown>;

/** Filters by eq/in and pages like PostgREST (1,000 rows at most). */
function fakeDb(tables: Record<string, Row[]>, error: { table: string; code: string; message: string } | null = null) {
  const from = (table: string) => {
    let rows = tables[table];
    let range: [number, number] = [0, 999];
    const b = {
      select: () => b,
      eq: (c: string, v: unknown) => { rows = rows.filter(r => r[c] === v); return b; },
      in: (c: string, v: unknown[]) => { rows = rows.filter(r => v.includes(r[c])); return b; },
      order: () => b,
      range: (f: number, t: number) => { range = [f, t]; return b; },
      then: (ok: (r: unknown) => unknown) => Promise.resolve(error?.table === table
        ? { data: null, error } : { data: rows.slice(range[0], range[1] + 1), error: null }).then(ok),
    };
    return b;
  };
  return { from } as unknown as SupabaseClient;
}

const account = (id: string, o: Row = {}) => ({
  id, institution: 'Example', name: 'IRA', account_type: null, mask: '1234',
  last_synced_at: '2026-12-01T00:00:00Z', holdings_complete: true, ...o,
});
const holding = (linked_account_id: string, o: Row = {}) => ({
  linked_account_id, security_id: 's1', ticker: 'VTI', figi: null, kind: 'etf', cusip: null, description: null,
  units: '2.5', market_value: '500.25', cost_basis: null, as_of: '2026-12-01T00:00:00Z', ...o,
});
const base = {
  portfolios: [{ id: 'p1' }, { id: 'p9' }],
  account_assignments: [
    { portfolio_id: 'p1', linked_account_id: 'l1', account_id: 'roth' },
    { portfolio_id: 'p1', linked_account_id: 'l2', account_id: null },
    { portfolio_id: 'p2', linked_account_id: 'l3', account_id: 'other' },
  ],
  linked_accounts: [account('l1'), account('l2', { holdings_complete: false, last_synced_at: null }), account('l3')],
  holdings: [holding('l1'), holding('l3')],
};

describe('fetchLinkedData', () => {
  it("loads only this portfolio's assigned accounts, with numbers parsed", async () => {
    const data = await fetchLinkedData(fakeDb(base), 'p1');
    expect(data.accounts.map(a => [a.id, a.accountId, a.holdingsComplete])).toEqual([['l1', 'roth', true], ['l2', null, false]]);
    expect(data.holdings).toEqual([{ ...holding('l1'), account_id: 'roth', units: 2.5, market_value: 500.25 }]);
  });

  it('nothing assigned: empty', async () => {
    expect(await fetchLinkedData(fakeDb(base), 'p9')).toEqual({ accounts: [], holdings: [] });
  });

  it('reads past 1,000 holdings', async () => {
    const many = Array.from({ length: 2300 }, (_, i) => holding('l1', { security_id: `s${i}` }));
    expect((await fetchLinkedData(fakeDb({ ...base, holdings: many }), 'p1')).holdings).toHaveLength(2300);
  });

  it.each([null, '', 'abc', Infinity])('a market value of %j fails the load rather than counting as zero', async market_value => {
    await expect(fetchLinkedData(fakeDb({ ...base, holdings: [holding('l1', { market_value })] }), 'p1'))
      .rejects.toMatchObject({ code: 'unexpected_response' });
  });

  it('an assigned account that cannot be read fails the load', async () => {
    await expect(fetchLinkedData(fakeDb({ ...base, linked_accounts: [account('l1')] }), 'p1'))
      .rejects.toMatchObject({ code: 'linked_account_missing', transient: true });
  });

  it.each(['account_assignments', 'linked_accounts', 'holdings'])('a database error on %s fails the load', async table => {
    await expect(fetchLinkedData(fakeDb(base, { table, code: '57014', message: 'x y' }), 'p1'))
      .rejects.toMatchObject({ code: '57014' });
  });

  it('a session that lost access reads nothing: an error, not "nothing linked"', async () => {
    const none = { portfolios: [], account_assignments: [], linked_accounts: [], holdings: [] };
    await expect(fetchLinkedData(fakeDb(none), 'p1')).rejects.toMatchObject({ code: 'portfolio_unreadable' });
  });

  it('a sync landing mid-read is read again; one that never settles fails', async () => {
    const tables = structuredClone(base) as typeof base;
    let reads = 0;
    let settleAfter = 1;
    const db = fakeDb(tables);
    const client = { from: (t: string) => {
      if (t === 'holdings' && reads++ < settleAfter) {
        tables.linked_accounts = tables.linked_accounts.map(a => ({ ...a, last_synced_at: `2026-12-02T00:00:0${reads}Z` }));
      }
      return db.from(t);
    } } as unknown as SupabaseClient;
    expect((await fetchLinkedData(client, 'p1')).accounts[0].lastSyncedAt).toBe('2026-12-02T00:00:01Z');
    settleAfter = 99;
    reads = 1;
    await expect(fetchLinkedData(client, 'p1')).rejects.toMatchObject({ code: 'changed_while_reading', transient: true });
  });

  it('an account never read is not linked yet', async () => {
    const tables = { ...base, account_assignments: base.account_assignments.map(a => ({ ...a, account_id: a.account_id ?? 'new' })) };
    expect(linkedDriftAccountIds(await fetchLinkedData(fakeDb(tables), 'p1'))).toEqual(['roth']);
  });
});

describe('snaptrade routes', () => {
  const client = (token: string | null = 'tok') => ({
    auth: { getSession: async () => ({ data: { session: token ? { access_token: token } : null }, error: null }) },
  }) as unknown as SupabaseClient;
  const reply = (status: number, body: unknown) => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
    vi.stubGlobal('fetch', f);
    return f;
  };
  afterEach(() => vi.unstubAllGlobals());

  it('sends the session token, never in the URL', async () => {
    const f = reply(200, { connections: [] });
    expect(await listConnections(client())).toEqual([]);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('/api/v1/snaptrade/connections');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('no session: no request', async () => {
    const f = reply(200, {});
    await expect(syncNow(client(null))).rejects.toMatchObject({ code: 'not_authenticated' });
    expect(f).not.toHaveBeenCalled();
  });

  it('a signed-out or revoked session (401 session_ended) is permanent, not retried', async () => {
    reply(401, { error: 'session_ended' });
    await expect(syncNow(client())).rejects.toMatchObject({ code: 'session_ended', transient: false });
  });

  it('connect returns an https link only', async () => {
    const f = reply(200, { url: 'https://portal.example/x' });
    expect(await connectUrl(client(), 'c1')).toBe('https://portal.example/x');
    expect(JSON.parse(f.mock.calls[0][1]!.body as string)).toEqual({ reconnect: 'c1' });
    for (const url of ['javascript:alert(1)', 'http://portal.example/', 5, undefined]) {
      reply(200, { url });
      await expect(connectUrl(client())).rejects.toMatchObject({ code: 'unexpected_response' });
    }
  });

  it('sync returns the run; accounts stay null when not read back', async () => {
    const run = { id: 1, status: 'partial', error_code: 'time_budget' };
    const f = reply(200, { run, accounts: null, holdings: null });
    expect(await syncNow(client(), 'auto_on_open', 'p1')).toEqual({ run, accounts: null });
    expect(JSON.parse(f.mock.calls[0][1]!.body as string)).toEqual({ trigger: 'auto_on_open', portfolioId: 'p1' });
  });

  it('remove escapes the ID', async () => {
    const f = reply(200, { ok: true });
    await removeConnection(client(), 'a/b');
    expect([f.mock.calls[0][0], f.mock.calls[0][1]!.method]).toEqual(['/api/v1/snaptrade/connections/a%2Fb', 'DELETE']);
  });

  it.each([
    [409, { error: 'sync_in_progress' }, 'sync_in_progress', true],
    [429, { error: 'sync_cooldown' }, 'sync_cooldown', true],
    [403, { error: 'linking_unavailable' }, 'linking_unavailable', false],
    [503, { error: 'snaptrade_rate_limited' }, 'snaptrade_rate_limited', true],
    [504, '<html>', 'http_504', true],
    [400, { error: 'Free text: 123' }, 'http_400', false],
    [200, '<html>', 'unexpected_response', false],
    [200, {}, 'unexpected_response', false],
  ])('%i %j → %s', async (status, body, code, transient) => {
    reply(status, body);
    await expect(syncNow(client())).rejects.toMatchObject({ code, transient });
  });

  it('offline is retryable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await expect(syncNow(client())).rejects.toMatchObject({ code: 'network', transient: true });
  });
});
