// Shared setup for the alert and history routes (spec-account-linking §5.13,
// §5.14, §6). Alpha and beta: only the personal key's owner
// (SNAPTRADE_PERSONAL_OWNER, §6.4) may use them; everyone else gets
// 403 alerts_unavailable and the app shows no Alerts or History.
//
// Everything here acts as the caller, under RLS and the table's column grants
// (D18): a user reads and writes only their own alert settings, for portfolios
// in their households, and never the server-written columns (episodes, last_*).
// The secret key is not used.

import type { SupabaseClient } from '@supabase/supabase-js';
import type { AlertRule, AlertSchedule, ClassState } from '../../src/alerts/types.js';
import { bearerToken, verifyAccessToken } from './auth.js';
import { dbError } from './dbError.js';
import { env } from './env.js';
import { badRequest, HttpError } from './errors.js';
import type { RequestContext } from './handler.js';
import { enforceUserRateLimit, type RateLimitRule } from './rateLimit.js';
import { userClient } from './supabase.js';

/** An alert as the app sees it. No amounts or tickers exist to leave out: the
 *  drifting list names asset classes only. */
export interface AlertView {
  id: string;
  portfolioId: string;
  enabled: boolean;
  schedule: AlertSchedule;
  day: number | null;
  rule: AlertRule;
  windowDays: number;
  minDays: number;
  lastRunAt: string | null;
  lastNotifiedAt: string | null;
  lastResult: 'in_band' | 'drift' | 'waiting' | 'error' | null;
  /** Episodes the cron has recorded: open ones, and any closed recently. */
  episodes: { assetClass: string; direction: 'over' | 'under'; since: string; emailed: boolean; closedOn: string | null }[];
}

/** The settings a user may set. */
export interface AlertInput {
  enabled: boolean;
  schedule: AlertSchedule;
  day: number | null;
  rule: AlertRule;
  windowDays: number;
  minDays: number;
}

export interface HistoryDay {
  date: string;
  inBand: boolean;
  classes: Record<string, { weight: number; target: number; tolerance: number; drift: number; state: ClassState }>;
}

export interface AlertsDb {
  /** require_session: the caller's user ID; 403 mfa_required when a second step is owed. */
  requireSession(): Promise<string>;
  list(userId: string): Promise<AlertView[]>;
  /** Creates or updates the caller's alert for the portfolio. 403 when the
   *  portfolio isn't in one of the caller's households. */
  save(userId: string, portfolioId: string, input: AlertInput): Promise<AlertView>;
  /** True when a row was deleted. */
  remove(userId: string, portfolioId: string): Promise<boolean>;
  /** Null when the caller can't see the portfolio. Oldest first. */
  history(portfolioId: string, from: string | null, to: string | null): Promise<HistoryDay[] | null>;
}

export interface AlertsDeps {
  verifyToken(token: string): Promise<{ userId: string }>;
  personalOwner(): string | undefined;
  db(accessToken: string): AlertsDb;
  limit(userId: string, rule: RateLimitRule): Promise<void>;
}

/** Generous: a person never meets them; they cap a stolen session or a runaway client. */
export const ALERT_RATE_RULES = {
  read: { route: 'alerts.read', windowSeconds: 600, max: 120 },
  write: { route: 'alerts.write', windowSeconds: 600, max: 30 },
} as const satisfies Record<string, RateLimitRule>;

export interface AlertsContext {
  userId: string;
  db: AlertsDb;
}

/** Authenticate the caller and check they may use alerts; 401 / 403 otherwise. */
export async function alertsContext(
  request: Request,
  ctx: RequestContext,
  deps: AlertsDeps,
  rule: RateLimitRule,
): Promise<AlertsContext> {
  const token = bearerToken(request);
  if (token === null) throw new HttpError(401, 'auth_missing');
  const { userId } = await deps.verifyToken(token);
  ctx.setUserId(userId);
  const owner = deps.personalOwner();
  if (owner === undefined || owner !== userId) throw new HttpError(403, 'alerts_unavailable');
  const db = deps.db(token);
  if ((await db.requireSession()) !== userId) throw new HttpError(401, 'auth_invalid');
  await deps.limit(userId, rule);
  return { userId, db };
}

// ─── Input ───────────────────────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const RULES: readonly AlertRule[] = ['instant', 'persistence', 'average'];
const SCHEDULES: readonly AlertSchedule[] = ['daily', 'weekly', 'monthly'];

/** The UUID after `prefix` in the request path, optionally followed by `suffix`. */
export function uuidFromPath(request: Request, prefix: string, suffix = ''): string {
  const path = new URL(request.url).pathname.replace(/\/+$/, '');
  if (!path.startsWith(prefix) || !path.endsWith(suffix)) throw badRequest();
  const id = path.slice(prefix.length, path.length - suffix.length);
  if (!UUID.test(id)) throw badRequest();
  return id.toLowerCase();
}

/** A `YYYY-MM-DD` query parameter, or null when absent. */
export function dateParam(request: Request, name: string): string | null {
  const v = new URL(request.url).searchParams.get(name);
  if (v === null || v === '') return null;
  if (!DATE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw badRequest();
  return v;
}

const int = (v: unknown, min: number, max: number): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw badRequest();
  return v;
};

/** Validates a PUT body. Every failure is the same 400. The limits are the
 *  table's own checks, so a bad value never reaches the database. */
export function parseAlertInput(raw: unknown): AlertInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw badRequest();
  const r = raw as Record<string, unknown>;
  if (typeof r.enabled !== 'boolean') throw badRequest();
  if (!SCHEDULES.includes(r.schedule as AlertSchedule)) throw badRequest();
  if (!RULES.includes(r.rule as AlertRule)) throw badRequest();
  const schedule = r.schedule as AlertSchedule;
  const day = schedule === 'daily' ? null
    : schedule === 'weekly' ? int(r.day, 0, 6)
    : int(r.day, 1, 28);
  const windowDays = int(r.windowDays, 1, 366);
  const minDays = int(r.minDays, 1, windowDays);
  return { enabled: r.enabled, schedule, day, rule: r.rule as AlertRule, windowDays, minDays };
}

// ─── Supabase implementation (as the caller) ─────────────────────────────────

const COLUMNS =
  'id, portfolio_id, enabled, schedule, day, rule, window_days, min_days, last_run_at, last_notified_at, last_result, episodes';

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function episodesView(raw: unknown): AlertView['episodes'] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
  const out: AlertView['episodes'] = [];
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    const split = key.lastIndexOf(':');
    const direction = key.slice(split + 1);
    const e = v as { since?: unknown; emailed?: unknown; closedOn?: unknown } | null;
    if (split <= 0 || (direction !== 'over' && direction !== 'under')) continue;
    if (typeof e !== 'object' || e === null || typeof e.since !== 'string' || !DATE.test(e.since)) continue;
    out.push({
      assetClass: key.slice(0, split), direction, since: e.since, emailed: e.emailed === true,
      closedOn: typeof e.closedOn === 'string' && DATE.test(e.closedOn) ? e.closedOn : null,
    });
  }
  return out;
}

export function toAlertView(r: Record<string, unknown>): AlertView {
  const result = r.last_result;
  return {
    id: String(r.id),
    portfolioId: String(r.portfolio_id),
    enabled: r.enabled === true,
    schedule: r.schedule as AlertSchedule,
    day: typeof r.day === 'number' ? r.day : null,
    rule: r.rule as AlertRule,
    windowDays: Number(r.window_days),
    minDays: Number(r.min_days),
    lastRunAt: str(r.last_run_at),
    lastNotifiedAt: str(r.last_notified_at),
    lastResult: result === 'in_band' || result === 'drift' || result === 'waiting' || result === 'error' ? result : null,
    episodes: episodesView(r.episodes),
  };
}

/** The most days one history request returns: four years of weekdays. */
export const HISTORY_MAX_DAYS = 1100;

export function supabaseAlertsDb(client: SupabaseClient): AlertsDb {
  return {
    async requireSession() {
      const { data, error } = await client.rpc('require_session');
      if (error) throw dbError(error);
      return String(data);
    },

    async list(userId) {
      const { data, error } = await client.from('alert_checks').select(COLUMNS)
        .eq('user_id', userId).order('created_at', { ascending: true });
      if (error) throw dbError(error);
      return ((data ?? []) as Record<string, unknown>[]).map(toAlertView);
    },

    async save(userId, portfolioId, input) {
      const settings = {
        enabled: input.enabled, schedule: input.schedule, day: input.day, rule: input.rule,
        window_days: input.windowDays, min_days: input.minDays,
      };
      const existing = await client.from('alert_checks').select('id')
        .eq('user_id', userId).eq('portfolio_id', portfolioId).maybeSingle();
      if (existing.error) throw dbError(existing.error);
      const write = existing.data === null
        // user_id defaults to auth.uid(); RLS refuses a portfolio outside the caller's households.
        ? client.from('alert_checks').insert({ portfolio_id: portfolioId, ...settings }).select(COLUMNS).single()
        : client.from('alert_checks').update(settings).eq('id', (existing.data as { id: string }).id)
          .select(COLUMNS).single();
      const { data, error } = await write;
      if (error) throw dbError(error);
      return toAlertView(data as Record<string, unknown>);
    },

    async remove(userId, portfolioId) {
      const { data, error } = await client.from('alert_checks').delete()
        .eq('user_id', userId).eq('portfolio_id', portfolioId).select('id');
      if (error) throw dbError(error);
      return ((data ?? []) as unknown[]).length > 0;
    },

    async history(portfolioId, from, to) {
      // No rows and no error is what a portfolio the caller can't see looks
      // like, so ask for the portfolio itself first.
      const portfolio = await client.from('portfolios').select('id').eq('id', portfolioId).maybeSingle();
      if (portfolio.error) throw dbError(portfolio.error);
      if (portfolio.data === null) return null;
      let query = client.from('portfolio_snapshots').select('snapshot_date, in_band, classes')
        .eq('portfolio_id', portfolioId);
      if (from !== null) query = query.gte('snapshot_date', from);
      if (to !== null) query = query.lte('snapshot_date', to);
      // The latest days when the range holds more than the cap.
      const { data, error } = await query.order('snapshot_date', { ascending: false }).limit(HISTORY_MAX_DAYS);
      if (error) throw dbError(error);
      return ((data ?? []) as { snapshot_date: string; in_band: boolean; classes: unknown }[])
        .map(s => ({
          date: s.snapshot_date,
          inBand: s.in_band === true,
          classes: (typeof s.classes === 'object' && s.classes !== null ? s.classes : {}) as HistoryDay['classes'],
        }))
        .reverse();
    },
  };
}

export const defaultAlertsDeps: AlertsDeps = {
  verifyToken: token => verifyAccessToken(token),
  personalOwner: () => env.snaptradePersonalOwner(),
  db: token => supabaseAlertsDb(userClient(token)),
  limit: (userId, rule) => enforceUserRateLimit(userId, rule),
};
