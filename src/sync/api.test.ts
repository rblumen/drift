import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { savePortfolio, SyncApiError, toSyncError, subscribePortfolio, listMemberships } from './api';

const rpcClient = (result: { data: unknown; error: unknown }) =>
  ({ rpc: vi.fn(async () => result) }) as unknown as SupabaseClient & { rpc: ReturnType<typeof vi.fn> };

describe('toSyncError', () => {
  it('treats a fetch failure (no SQLSTATE) as a retryable network error', () => {
    expect(toSyncError({ code: '', message: 'TypeError: Failed to fetch' })).toMatchObject({ code: 'network', transient: true });
    expect(toSyncError(new TypeError('Failed to fetch'))).toMatchObject({ code: 'network', transient: true });
  });

  it('keeps Drift error codes and marks access and input errors permanent', () => {
    expect(toSyncError({ code: '42501', message: 'forbidden' })).toMatchObject({ code: 'forbidden', transient: false });
    expect(toSyncError({ code: '22023', message: 'invalid_state' })).toMatchObject({ code: 'invalid_state', transient: false });
  });

  it('a signed-out or revoked session is permanent: sign in again, never a retry loop', async () => {
    // private.require_uid() raises this when the token's session no longer exists
    // (20261207121000_require_live_session.sql).
    expect(toSyncError({ code: '42501', message: 'not_authenticated' })).toMatchObject({ code: 'not_authenticated', transient: false });
    expect(toSyncError({ code: '42501', message: 'mfa_required' })).toMatchObject({ code: 'mfa_required', transient: false });
    const client = rpcClient({ data: null, error: { code: '42501', message: 'not_authenticated' } });
    await expect(savePortfolio(client, 'p1', 0, {}))
      .rejects.toMatchObject({ code: 'not_authenticated', transient: false });
  });

  it('does not retry a save the database rejects as too large', () => {
    expect(toSyncError({ code: '22023', message: 'payload_too_large' })).toMatchObject({ code: 'payload_too_large', transient: false });
  });

  it('retries server-side and token problems', () => {
    expect(toSyncError({ code: '57014', message: 'canceling statement due to statement timeout' })).toMatchObject({ code: '57014', transient: true });
    expect(toSyncError({ code: 'PGRST301', message: 'JWT expired' })).toMatchObject({ transient: true });
  });

  it('never carries free-text messages (which could quote data)', () => {
    const e = toSyncError({ code: '23514', message: 'new row for relation "portfolios" violates check constraint' });
    expect(e.code).toBe('23514');
    expect(e.message).not.toContain('portfolios');
  });

  it('a thrown bug is not mistaken for being offline', () => {
    expect(toSyncError(new Error('boom'))).toMatchObject({ code: 'client_error', transient: false });
  });
});

describe('savePortfolio', () => {
  it('passes the seen revision and returns the new one', async () => {
    const client = rpcClient({ data: { status: 'ok', revision: 4 }, error: null });
    await expect(savePortfolio(client, 'p1', 3, { version: 1 })).resolves.toEqual({ status: 'ok', revision: 4 });
    expect(client.rpc).toHaveBeenCalledWith('save_portfolio', {
      p_portfolio_id: 'p1', p_seen_revision: 3, p_state: { version: 1 }, p_mappings: {},
    });
  });

  it('maps a conflict to the current row', async () => {
    const client = rpcClient({
      data: {
        status: 'conflict',
        portfolio: { id: 'p1', household_id: 'h1', name: 'Ours', state: { version: 1 }, schema_version: 1, revision: '5', updated_by: 'u2', updated_at: '2026-11-29T12:00:00Z' },
      },
      error: null,
    });
    await expect(savePortfolio(client, 'p1', 3, { version: 1 })).resolves.toEqual({
      status: 'conflict',
      portfolio: { id: 'p1', householdId: 'h1', name: 'Ours', state: { version: 1 }, revision: 5, updatedBy: 'u2', updatedAt: '2026-11-29T12:00:00Z' },
    });
  });

  it('rejects with a SyncApiError on an RPC error or an unexpected reply', async () => {
    await expect(savePortfolio(rpcClient({ data: null, error: { code: '42501', message: 'forbidden' } }), 'p1', 0, {}))
      .rejects.toMatchObject({ code: 'forbidden', transient: false });
    await expect(savePortfolio(rpcClient({ data: { status: 'saved' }, error: null }), 'p1', 0, {}))
      .rejects.toBeInstanceOf(SyncApiError);
  });
});

describe('queries and Realtime', () => {
  it('listMemberships reads only the caller\'s rows, oldest first', async () => {
    const calls: unknown[][] = [];
    const builder = {
      select: (...a: unknown[]) => { calls.push(['select', ...a]); return builder; },
      eq: (...a: unknown[]) => { calls.push(['eq', ...a]); return builder; },
      order: (...a: unknown[]) => { calls.push(['order', ...a]); return builder; },
      then: (ok: (r: unknown) => unknown) =>
        Promise.resolve({ data: [{ household_id: 'h1', role: 'owner', created_at: 't' }], error: null }).then(ok),
    };
    const client = { from: vi.fn(() => builder) } as unknown as SupabaseClient;
    await expect(listMemberships(client, 'u1')).resolves.toEqual([{ householdId: 'h1', role: 'owner', createdAt: 't' }]);
    expect(calls).toContainEqual(['eq', 'user_id', 'u1']);
    expect(calls).toContainEqual(['order', 'created_at', { ascending: true }]);
  });

  it('subscribePortfolio filters on the one row and reports revisions', () => {
    let handler: ((p: unknown) => void) | null = null;
    let onStatus: ((s: string) => void) | null = null;
    const channel = {
      on: vi.fn((_t: string, _f: unknown, cb: (p: unknown) => void) => { handler = cb; return channel; }),
      subscribe: vi.fn((cb: (s: string) => void) => { onStatus = cb; return channel; }),
    };
    const client = { channel: vi.fn(() => channel), removeChannel: vi.fn(async () => 'ok') } as unknown as SupabaseClient;
    const seen: (number | null)[] = [];
    const stop = subscribePortfolio(client, 'p1', r => seen.push(r));
    expect(channel.on).toHaveBeenCalledWith(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'portfolios', filter: 'id=eq.p1' },
      expect.any(Function),
    );
    onStatus!('SUBSCRIBED');
    handler!({ new: { revision: 7 } });
    expect(seen).toEqual([null, 7]);
    stop();
    expect((client as unknown as { removeChannel: ReturnType<typeof vi.fn> }).removeChannel).toHaveBeenCalledWith(channel);
  });
});
