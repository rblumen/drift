// Problem-report building blocks (spec §5.9). Synthetic values only.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppState } from '../ingest/schema';
import { anonymizeSnapshot, scrubMessage, scrubStack } from '../ingest/reportSafety';
import { SyncApiError } from '../sync/api';
import { callServer } from '../sync/serverApi';
import {
  clearDiagnosticsForTests, errorRef, pathLabel, recentClientErrors, recentFailedRequests,
  recordClientError, shortRef, withErrorRef,
} from './diagnostics';
import { buildReport } from './report';

afterEach(() => {
  clearDiagnosticsForTests();
  vi.unstubAllGlobals();
});

describe('scrubbing', () => {
  it('removes values from messages', () => {
    expect(scrubMessage('Cannot read "VTI" at $12,345.67 for pat@example.com a0000000-0000-4000-8000-000000000001'))
      .toBe('Cannot read "…" at # for <email> <id>');
    expect(scrubMessage('TypeError: no class for VTI or BRK.B')).toBe('TypeError: no class for <sym> or <sym>');
    expect(scrubMessage('x'.repeat(500))).toHaveLength(300);
  });

  it('keeps only stack frames', () => {
    expect(scrubStack('Error: VTI 1000\n    at f (https://drift.test/a.js?v=1:2:3)\n    at g (b.js:4:5)'))
      .toBe('at f (https://drift.test/a.js:2:3)\nat g (b.js:4:5)');
    expect(scrubStack(undefined)).toBeNull();
  });

  it('labels paths without IDs', () => {
    expect(pathLabel('alerts/c0000000-0000-4000-8000-000000000001')).toBe('alerts/:id');
    expect(pathLabel('portfolios/abc123/history?from=2026-01-01')).toBe('portfolios/:id/history');
    expect(pathLabel('snaptrade/sync')).toBe('snaptrade/sync');
  });

  it('keeps the last ten client errors, scrubbed', () => {
    for (let i = 0; i < 12; i++) recordClientError(new Error(`failed on ${i} VTI`));
    const errs = recentClientErrors();
    expect(errs).toHaveLength(10);
    expect(errs[0].message).toBe('Error: failed on # <sym>');
  });
});

describe('error refs', () => {
  it('is the first 8 hex characters of the request ID', () => {
    expect(shortRef('7f3k9a2b-0000')).toBeNull(); // not hex
    expect(shortRef('7f3c9a2b-1111-4000-8000-000000000000')).toBe('7F3C9A2B');
    expect(shortRef(null)).toBeNull();
  });

  it('a failed API call carries its ref and is kept for a report', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'db_unavailable' }), {
      status: 503, headers: { 'X-Request-Id': '7f3c9a2b-1111-4000-8000-000000000000' },
    })));
    const client = { auth: { getSession: async () => ({ data: { session: { access_token: 't' } }, error: null }) } } as unknown as SupabaseClient;
    const err = await callServer(client, 'GET', 'alerts/c0000000-0000-4000-8000-000000000001').catch(e => e);
    expect(err).toBeInstanceOf(SyncApiError);
    expect(err.code).toBe('db_unavailable');
    expect(errorRef(err)).toBe('7F3C9A2B');
    expect(withErrorRef('That failed.', err)).toBe('That failed. Error ref 7F3C9A2B.');
    expect(recentFailedRequests()).toEqual([expect.objectContaining({
      path: 'alerts/:id', status: 503, code: 'db_unavailable', requestId: '7f3c9a2b-1111-4000-8000-000000000000',
    })]);
    expect(withErrorRef('Plain.', new Error('x'))).toBe('Plain.');
  });
});

describe('anonymizeSnapshot', () => {
  const state = {
    version: 1,
    accounts: [
      { id: 'acct-9876', name: 'Alex IRA', institution: 'Brokerage A', type: 'TRADITIONAL_IRA', ownerPersonIds: ['p1'] },
      { id: 'acct-98', name: 'Sam Roth', institution: 'Brokerage B', type: 'ROTH_IRA' },
    ],
    positions: [{ accountId: 'acct-9876', ticker: 'TEST1', marketValue: 100 }, { accountId: 'acct-98', ticker: 'TEST2', marketValue: 50 }],
    strategy: { placement: { US_BONDS: ['account:acct-98'] } },
    linkedPositionOverrides: { 'acct-9876:TEST1': { locked: true } },
    people: [{ id: 'p1', name: 'Alex' }],
  } as unknown as AppState;

  it('replaces names and account IDs everywhere, keeps amounts and tickers', () => {
    const out = anonymizeSnapshot(state);
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/Alex|Sam|acct-98/);
    expect(out.accounts.map(a => [a.id, a.name])).toEqual([['account-1', 'Account 1'], ['account-2', 'Account 2']]);
    expect(out.positions).toEqual([
      { accountId: 'account-1', ticker: 'TEST1', marketValue: 100 },
      { accountId: 'account-2', ticker: 'TEST2', marketValue: 50 },
    ]);
    expect((out.strategy as unknown as { placement: Record<string, string[]> }).placement.US_BONDS).toEqual(['account:account-2']);
    expect(out.linkedPositionOverrides).toEqual({ 'account-1:TEST1': { locked: true } });
    expect(out.people).toEqual([{ id: 'p1', name: 'Person 1' }]);
    expect(state.accounts[0].name).toBe('Alex IRA'); // not mutated
  });

  it('buildReport includes the snapshot only when given, anonymized', () => {
    const r = buildReport({ description: ' x ', tab: 'results', syncRuns: [], snapshot: null, app: 'dev', sha: 'abc1234', browser: 'UA' });
    expect(r).toMatchObject({ kind: 'problem', description: 'x', snapshot: null, diagnostics: { tab: 'results', app: 'dev' } });
    const withSnap = buildReport({ description: 'x', tab: 'results', syncRuns: [], snapshot: state });
    expect(withSnap.snapshot?.accounts[0].name).toBe('Account 1');
  });
});
