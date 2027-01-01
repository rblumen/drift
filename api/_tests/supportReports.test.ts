// POST /api/v1/support/reports (spec §5.9). Synthetic data only.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseAppState, type AppState } from '../../src/ingest/schema.js';
import { decrypt, encryptionContext, parseKeyring } from '../_lib/crypto.js';
import { sendReportNotice, SUPPORT_ADDRESS } from '../_lib/email.js';
import { HttpError } from '../_lib/errors.js';
import { handler } from '../_lib/handler.js';
import { cleanDiagnostics, encryptSnapshot, parseReport } from '../_lib/support.js';
import { createReportHandler, type ReportsDeps } from '../v1/support/reports.js';

const USER = 'a0000000-0000-4000-8000-000000000001';
const RING = parseKeyring(`v1:${Buffer.alloc(32, 7).toString('base64')}`);

const BASE = parseAppState(JSON.parse(readFileSync(join(__dirname, '../../src/data/fixtures/529-rebalance-limit-demo.json'), 'utf8')));
const state: AppState = {
  ...BASE,
  accounts: [
    { id: 'acct-123456789', name: 'Alex Roth at Brokerage A', institution: 'Brokerage A', type: 'ROTH_IRA' },
  ] as AppState['accounts'],
  positions: [{ accountId: 'acct-123456789', ticker: 'TEST1', marketValue: 1000 }],
  people: [{ id: 'p1', name: 'Alex' }],
};

function setup() {
  const stored: { kind: string; description: string | null; diagnostics: unknown; snapshotEnc: string | null }[] = [];
  const deps: ReportsDeps = {
    verifyToken: async t => {
      if (t !== 'tok') throw new HttpError(401, 'auth_invalid');
      return { userId: USER };
    },
    db: () => ({
      submit: vi.fn(async (kind, description, diagnostics, snapshotEnc) => {
        stored.push({ kind, description, diagnostics, snapshotEnc });
        return stored.length;
      }),
    }),
    limit: vi.fn(async () => {}),
    encrypt: (s, u) => encryptSnapshot(s, u, RING),
    notify: vi.fn(async () => true),
  };
  const lines: string[] = [];
  const route = handler({ route: 'support.reports', methods: ['POST'], sink: l => lines.push(l) }, createReportHandler(deps));
  const post = (body: unknown, token: string | null = 'tok') => route(new Request('https://drift.test/api/v1/support/reports', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
  return { stored, deps, post, lines };
}

describe('POST /api/v1/support/reports', () => {
  it('needs a signed-in caller', async () => {
    const s = setup();
    expect((await s.post({ description: 'x' }, null)).status).toBe(401);
    expect(s.stored).toHaveLength(0);
  });

  it('stores the report and sends a notice without its contents', async () => {
    const s = setup();
    const res = await s.post({ kind: 'problem', description: '  Sync fails  ', diagnostics: { tab: 'results' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id: 1 });
    expect(s.stored[0]).toMatchObject({ kind: 'problem', description: 'Sync fails', snapshotEnc: null });
    expect(s.deps.notify).toHaveBeenCalledWith(1, 'problem');
    expect(s.lines.join('\n')).not.toMatch(/Sync fails/);
  });

  it('anonymizes and encrypts an included snapshot for this user', async () => {
    const s = setup();
    expect((await s.post({ description: 'x', snapshot: state })).status).toBe(200);
    const enc = s.stored[0].snapshotEnc!;
    expect(enc).toMatch(/^v1:/);
    expect(enc).not.toMatch(/Alex/);
    const plain = JSON.parse(decrypt(enc, encryptionContext('support_reports', USER), RING)) as AppState;
    expect(plain.accounts[0].name).toBe('Account 1');
    expect(plain.accounts[0].id).toBe('account-1');
    expect(plain.positions[0].accountId).toBe('account-1');
    expect(plain.people[0].name).toBe('Person 1');
    expect(JSON.stringify(plain)).not.toMatch(/123456789|Alex/);
    expect(() => decrypt(enc, encryptionContext('support_reports', 'someone-else'), RING)).toThrow();
  });

  it('rejects malformed reports', async () => {
    const s = setup();
    for (const body of ['not json', {}, { kind: 'spam' }, { description: 5 }, { description: 'x'.repeat(4001) }, { snapshot: { nope: 1 } }]) {
      expect((await s.post(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(s.stored).toHaveLength(0);
  });

  it('is rate-limited before reading the body', async () => {
    const s = setup();
    vi.mocked(s.deps.limit).mockRejectedValueOnce(new HttpError(429, 'rate_limited'));
    expect((await s.post({ description: 'x' })).status).toBe(429);
    expect(s.stored).toHaveLength(0);
  });

  it('a failed notice still stores the report', async () => {
    const s = setup();
    vi.mocked(s.deps.notify).mockRejectedValueOnce(new Error('down'));
    expect((await s.post({ description: 'x' })).status).toBe(200);
  });
});

describe('cleanDiagnostics', () => {
  it('keeps known fields, scrubs values, drops the rest', () => {
    const d = cleanDiagnostics({
      app: 'v0.11.0+3 (abc1234)', sha: 'abc1234', browser: 'Mozilla/5.0', tab: 'results',
      errors: [{ message: 'TypeError: cannot read "VTI" of $1,234.56', stack: 'at f (app.js:1:2)\nnoise', at: '2026-12-26T10:00:00.000Z' }],
      failedRequests: [
        { path: 'alerts/:id', status: 500, code: 'db_unavailable', requestId: '7f3k9a2b-0000-4000-8000-000000000000', at: '2026-12-26T10:00:00.000Z' },
        { path: 'alerts/<script>', status: 500, code: 'x' },
      ],
      syncRuns: [{ id: 3, trigger: 'manual', status: 'error', errorCode: 'snaptrade_unavailable', holdings: [1, 2] }],
      holdings: [{ ticker: 'VTI' }],
    });
    expect(JSON.stringify(d)).not.toMatch(/VTI|1,234|holdings/);
    expect(d.errors[0].message).toBe('TypeError: cannot read "…" of #');
    expect(d.errors[0].stack).toBe('at f (app.js:1:2)');
    expect(d.failedRequests).toHaveLength(1);
    expect(d.failedRequests[0].requestId).toBeNull(); // not a UUID
    expect(d.syncRuns[0]).toMatchObject({ id: 3, errorCode: 'snaptrade_unavailable' });
  });

  it('parseReport defaults to a problem report', () => {
    expect(parseReport({ description: 'x' }).kind).toBe('problem');
  });
});

describe('sendReportNotice', () => {
  it('emails support@ the number only', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    expect(await sendReportNotice(42, 'problem', fetchImpl as unknown as typeof fetch, 'key')).toBe(true);
    const body = JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.to).toEqual([SUPPORT_ADDRESS]);
    expect(body.subject).toBe('New report #42');
    expect(await sendReportNotice(42, 'problem', fetchImpl as unknown as typeof fetch, undefined)).toBe(false);
  });
});
