// The alert and history routes (spec-account-linking §5.13, §5.14, §6).
// Synthetic data only; the database is an in-memory fake.

import { describe, expect, it, vi } from 'vitest';
import {
  dateParam, parseAlertInput, toAlertView, uuidFromPath,
  type AlertInput, type AlertsDb, type AlertsDeps, type AlertView, type HistoryDay,
} from '../_lib/alerts.js';
import { HttpError } from '../_lib/errors.js';
import { handler } from '../_lib/handler.js';
import { createAlertHandler } from '../v1/alerts/[id].js';
import { createListAlertsHandler } from '../v1/alerts/index.js';
import { createHistoryHandler } from '../v1/portfolios/[id]/history.js';

const OWNER = 'a0000000-0000-4000-8000-000000000001';
const OTHER = 'a0000000-0000-4000-8000-000000000002';
const P1 = 'c0000000-0000-4000-8000-000000000001';
const NOT_MINE = 'c0000000-0000-4000-8000-000000000009';
const TOKENS: Record<string, string> = { 'owner-token': OWNER, 'other-token': OTHER };

const settings: AlertInput = { enabled: true, schedule: 'daily', day: null, rule: 'persistence', windowDays: 5, minDays: 3 };

function setup(opts: { owner?: string | undefined; mfaOwed?: boolean } = {}) {
  const alerts = new Map<string, AlertView>();
  const days: HistoryDay[] = [
    { date: '2026-12-07', inBand: true, classes: { US_LARGE_CAP: { weight: 0.6, target: 0.6, tolerance: 0.05, drift: 0, state: 'in' } } },
    { date: '2026-12-08', inBand: false, classes: { US_LARGE_CAP: { weight: 0.7, target: 0.6, tolerance: 0.05, drift: 0.1, state: 'over' } } },
  ];
  const db: AlertsDb = {
    requireSession: vi.fn(async () => {
      if (opts.mfaOwed) throw new HttpError(403, 'mfa_required');
      return OWNER;
    }),
    list: vi.fn(async () => [...alerts.values()]),
    save: vi.fn(async (_user, portfolioId, input) => {
      if (portfolioId === NOT_MINE) throw new HttpError(403, 'forbidden');
      const view: AlertView = {
        id: `alert-${portfolioId}`, portfolioId, ...input,
        lastRunAt: null, lastNotifiedAt: null, lastResult: null, episodes: [],
      };
      alerts.set(portfolioId, view);
      return view;
    }),
    remove: vi.fn(async (_user, portfolioId) => alerts.delete(portfolioId)),
    history: vi.fn(async (portfolioId, from, to) => (portfolioId === NOT_MINE ? null
      : days.filter(d => (from === null || d.date >= from) && (to === null || d.date <= to)))),
  };
  const deps: AlertsDeps = {
    verifyToken: async token => {
      if (!(token in TOKENS)) throw new HttpError(401, 'auth_invalid');
      return { userId: TOKENS[token] };
    },
    personalOwner: () => ('owner' in opts ? opts.owner : OWNER),
    db: () => db,
    limit: vi.fn(async () => {}),
  };
  const lines: string[] = [];
  const sink = (l: string) => lines.push(l);
  const routes = {
    list: handler({ route: 'alerts.list', methods: ['GET'], sink }, createListAlertsHandler(deps)),
    item: handler({ route: 'alerts.item', methods: ['PUT', 'DELETE'], sink }, createAlertHandler(deps)),
    history: handler({ route: 'portfolios.history', methods: ['GET'], sink }, createHistoryHandler(deps)),
  };
  const call = async (route: keyof typeof routes, method: string, path: string, body?: unknown, token: string | null = 'owner-token') => {
    const res = await routes[route](new Request(`https://drift.example.test/api/v1/${path}`, {
      method,
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, log: lines[lines.length - 1] };
  };
  return { db, deps, alerts, call };
}

describe('who may use alerts and history', () => {
  const requests: [route: 'list' | 'item' | 'history', method: string, path: string, body?: unknown][] = [
    ['list', 'GET', 'alerts'],
    ['item', 'PUT', `alerts/${P1}`, settings],
    ['item', 'DELETE', `alerts/${P1}`],
    ['history', 'GET', `portfolios/${P1}/history`],
  ];

  it.each(requests)('%s %s: 401 without a valid token', async (route, method, path, body) => {
    const { call, db } = setup();
    expect((await call(route, method, path, body, null)).body).toEqual({ error: 'auth_missing' });
    expect((await call(route, method, path, body, 'bad')).status).toBe(401);
    expect(db.requireSession).not.toHaveBeenCalled();
  });

  it.each(requests)('%s %s: anyone but the owner gets 403 alerts_unavailable', async (route, method, path, body) => {
    const { call, db } = setup();
    const res = await call(route, method, path, body, 'other-token');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'alerts_unavailable' });
    for (const fn of Object.values(db)) expect(fn).not.toHaveBeenCalled();
  });

  it.each(requests)('%s %s: nobody may when no owner is configured', async (route, method, path, body) => {
    const { call } = setup({ owner: undefined });
    expect((await call(route, method, path, body)).body).toEqual({ error: 'alerts_unavailable' });
  });

  it.each(requests)('%s %s: a second sign-in step still owed is refused', async (route, method, path, body) => {
    const { call, db } = setup({ mfaOwed: true });
    expect((await call(route, method, path, body)).body).toEqual({ error: 'mfa_required' });
    expect(db.list).not.toHaveBeenCalled();
    expect(db.save).not.toHaveBeenCalled();
    expect(db.history).not.toHaveBeenCalled();
  });

  it('applies the rate limit before touching alert data', async () => {
    const { call, deps, db } = setup();
    vi.mocked(deps.limit).mockRejectedValueOnce(new HttpError(429, 'rate_limited'));
    expect((await call('list', 'GET', 'alerts')).status).toBe(429);
    expect(db.list).not.toHaveBeenCalled();
  });
});

describe('alerts', () => {
  it('creates, lists, replaces and deletes the alert for a portfolio', async () => {
    const { call } = setup();
    expect((await call('list', 'GET', 'alerts')).body).toEqual({ alerts: [] });

    const made = await call('item', 'PUT', `alerts/${P1}`, { ...settings, schedule: 'weekly', day: 5 });
    expect(made.status).toBe(200);
    expect(made.body.alert).toMatchObject({ portfolioId: P1, schedule: 'weekly', day: 5, enabled: true });

    const paused = await call('item', 'PUT', `alerts/${P1}`, { ...settings, enabled: false });
    expect(paused.body.alert).toMatchObject({ enabled: false, schedule: 'daily', day: null });
    expect(((await call('list', 'GET', 'alerts')).body.alerts as unknown[])).toHaveLength(1);

    expect((await call('item', 'DELETE', `alerts/${P1}`)).body).toEqual({ ok: true, removed: true });
    expect((await call('item', 'DELETE', `alerts/${P1}`)).body).toEqual({ ok: true, removed: false });
  });

  it("refuses a portfolio outside the caller's households", async () => {
    const { call } = setup();
    const res = await call('item', 'PUT', `alerts/${NOT_MINE}`, settings);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'forbidden' });
  });

  it('answers 400 for a bad path or body, and saves nothing', async () => {
    const { call, db } = setup();
    for (const path of ['alerts/not-a-uuid', `alerts/${P1}/extra`, 'alerts/']) {
      expect((await call('item', 'PUT', path, settings)).status).toBe(400);
    }
    for (const body of [
      [], 'x', {}, { ...settings, enabled: 'yes' }, { ...settings, schedule: 'hourly' }, { ...settings, rule: 'vibes' },
      { ...settings, schedule: 'weekly', day: 7 }, { ...settings, schedule: 'weekly' }, { ...settings, schedule: 'monthly', day: 29 },
      { ...settings, windowDays: 0 }, { ...settings, windowDays: 367 }, { ...settings, windowDays: 5.5 },
      { ...settings, minDays: 6 }, { ...settings, minDays: 0 },
    ]) {
      const res = await call('item', 'PUT', `alerts/${P1}`, body);
      expect(res.body, JSON.stringify(body)).toEqual({ error: 'invalid_request' });
    }
    expect(db.save).not.toHaveBeenCalled();
  });

  it('parseAlertInput keeps only the settings a user may set', () => {
    const parsed = parseAlertInput({
      ...settings, schedule: 'daily', day: 3,
      episodes: { 'US_LARGE_CAP:over': { since: '2026-01-01', emailed: true } },
      last_result: 'in_band', user_id: OTHER, class_overrides: { X: {} },
    });
    expect(parsed).toEqual(settings); // day dropped for daily; nothing server-written passes through
  });

  it('toAlertView shows episodes by class and direction, and drops what it cannot read', () => {
    const view = toAlertView({
      id: 'x', portfolio_id: P1, enabled: true, schedule: 'daily', day: null, rule: 'persistence',
      window_days: 5, min_days: 3, last_run_at: '2026-12-09T22:00:00Z', last_notified_at: null, last_result: 'drift',
      episodes: {
        'US_LARGE_CAP:over': { since: '2026-12-09', emailed: true },
        'FIXED_INCOME:under': { since: '2026-12-01', emailed: true, closedOn: '2026-12-05' },
        'BAD:sideways': { since: '2026-12-01' },
        junk: 4,
      },
    });
    expect(view.episodes).toEqual([
      { assetClass: 'US_LARGE_CAP', direction: 'over', since: '2026-12-09', emailed: true, closedOn: null },
      { assetClass: 'FIXED_INCOME', direction: 'under', since: '2026-12-01', emailed: true, closedOn: '2026-12-05' },
    ]);
    expect(view).toMatchObject({ lastResult: 'drift', windowDays: 5, minDays: 3 });
    expect(toAlertView({ id: 'x', portfolio_id: P1, last_result: 'weird', episodes: null }).lastResult).toBeNull();
  });
});

describe('history', () => {
  it('returns the snapshots, oldest first, within the dates asked for', async () => {
    const { call, db } = setup();
    const all = await call('history', 'GET', `portfolios/${P1}/history`);
    expect((all.body.snapshots as HistoryDay[]).map(s => s.date)).toEqual(['2026-12-07', '2026-12-08']);
    const one = await call('history', 'GET', `portfolios/${P1}/history?from=2026-12-08&to=2026-12-31`);
    expect((one.body.snapshots as HistoryDay[]).map(s => s.date)).toEqual(['2026-12-08']);
    expect(db.history).toHaveBeenLastCalledWith(P1, '2026-12-08', '2026-12-31');
  });

  it('404 for a portfolio the caller cannot see', async () => {
    const { call } = setup();
    const res = await call('history', 'GET', `portfolios/${NOT_MINE}/history`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not_found' });
  });

  it('400 for bad dates or a bad path', async () => {
    const { call, db } = setup();
    for (const q of ['from=yesterday', 'to=2026-13-40', 'from=2026-12-09&to=2026-12-01', 'from=2026-1-1']) {
      expect((await call('history', 'GET', `portfolios/${P1}/history?${q}`)).status, q).toBe(400);
    }
    expect((await call('history', 'GET', 'portfolios/nope/history')).status).toBe(400);
    expect(db.history).not.toHaveBeenCalled();
  });

  it('path and date helpers', () => {
    const req = (url: string) => new Request(`https://drift.example.test${url}`);
    expect(uuidFromPath(req(`/api/v1/portfolios/${P1.toUpperCase()}/history/`), '/api/v1/portfolios/', '/history')).toBe(P1);
    expect(() => uuidFromPath(req(`/api/v1/other/${P1}`), '/api/v1/alerts/')).toThrow();
    expect(dateParam(req('/x'), 'from')).toBeNull();
    expect(dateParam(req('/x?from=2026-12-01'), 'from')).toBe('2026-12-01');
  });
});

describe('logs', () => {
  it('carry the route, status and user ID only', async () => {
    const { call } = setup();
    const { log } = await call('item', 'PUT', `alerts/${P1}`, settings);
    const line = JSON.parse(log) as Record<string, unknown>;
    expect(Object.keys(line).sort()).toEqual(
      ['duration_ms', 'error_code', 'level', 'method', 'msg', 'request_id', 'route', 'status', 'user_id']);
    expect(line).toMatchObject({ route: 'alerts.item', status: 200, user_id: OWNER });
    expect(log).not.toContain(P1);
  });
});
