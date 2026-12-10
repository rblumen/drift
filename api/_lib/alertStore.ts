// The alert cron's database access, with the secret key (spec-account-linking
// §5.13, §5.14, D18: "the alert cron" is on the secret key's list).
//
// The cron has no user token: it runs for the personal key's owner, whose ID
// comes from the server's configuration (SNAPTRADE_PERSONAL_OWNER), never from
// a request. The key bypasses RLS, so everything here is bound to that one user:
//   * reads: the households they belong to, those households' portfolios, the
//     linked accounts and holdings assigned to those portfolios, their own
//     enabled alerts, and those portfolios' snapshots;
//   * writes: a portfolio's snapshot for one day, and the server-written
//     columns of the owner's own alerts (episodes, last_*);
//   * begin_cron_sync, which starts the owner's `cron` sync run.
// Nothing here logs, and nothing returns more than the cron computes with.

import type { LinkedHolding } from '../../src/ingest/compose.js';
import type {
  AlertRule, AlertSchedule, AlertSettings, DriftSnapshot, Episodes, RuleSettings, SnapshotClasses,
} from '../../src/alerts/types.js';
import { dbError } from './dbError.js';
import { HttpError } from './errors.js';
import { supabaseAdmin } from './supabaseAdmin.js';

export interface CronSyncRun {
  run_id: number;
  is_new: boolean;
}

export interface StoredPortfolio {
  id: string;
  /** The saved AppState, unparsed. */
  state: unknown;
}

export interface PortfolioLinked {
  accounts: { accountId: string | null; lastSyncedAt: string | null }[];
  holdings: LinkedHolding[];
}

export interface AlertRow {
  id: string;
  portfolioId: string;
  settings: AlertSettings;
  episodes: Episodes;
  lastFailureNotifiedAt: string | null;
}

export type AlertRunResult = 'in_band' | 'drift' | 'waiting' | 'error';

export interface AlertPatch {
  lastRunAt: string;
  lastResult: AlertRunResult;
  episodes?: Episodes;
  lastNotifiedAt?: string;
  lastFailureNotifiedAt?: string;
}

export interface SnapshotRow {
  date: string;
  takenAt: string;
  classes: SnapshotClasses;
  inBand: boolean;
  engineSha: string;
  /** `cron` (the daily check) or `sync` (a manual sync). */
  source: 'cron' | 'sync';
}

export interface AlertStore {
  beginCronSync(): Promise<CronSyncRun>;
  /** The owner's stored linked accounts, by ID (for the sync's ordering). */
  lastSynced(): Promise<Map<string, { lastSyncedAt: string | null; loginId: string }>>;
  /** Portfolios of the households the owner belongs to. */
  portfolios(): Promise<StoredPortfolio[]>;
  linked(portfolioId: string): Promise<PortfolioLinked>;
  /** The owner's enabled alerts. */
  alerts(): Promise<AlertRow[]>;
  /** The portfolio's latest `limit` snapshots. */
  snapshots(portfolioId: string, limit: number): Promise<DriftSnapshot[]>;
  /** Writes the day's snapshot; a later run the same day replaces it. */
  writeSnapshot(portfolioId: string, row: SnapshotRow): Promise<void>;
  saveAlert(id: string, patch: AlertPatch): Promise<void>;
  /** Where the owner's alert emails go, or null if the account has no address. */
  ownerEmail(): Promise<string | null>;
}

type Rows = Record<string, unknown>[];
type Result = PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;

const PAGE = 1000;

/** Every row: the API returns at most 1,000 at a time, without saying so. */
async function allRows(page: (from: number, to: number) => Result): Promise<Rows> {
  const out: Rows = [];
  for (;;) {
    const { data, error } = await page(out.length, out.length + PAGE - 1);
    if (error) throw dbError(error);
    const rows = (data ?? []) as Rows;
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

/** A numeric column, as a number. A bad one fails the read: a holding counted
 *  as zero would look sold. */
function num(v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new HttpError(503, 'db_unavailable');
  return n;
}
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));

const RULES: readonly AlertRule[] = ['instant', 'persistence', 'average'];
const SCHEDULES: readonly AlertSchedule[] = ['daily', 'weekly', 'monthly'];
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `class_overrides` as stored (`window_days`, `min_days`) → rule settings.
 *  Anything unreadable is dropped, so the alert falls back to its own rule. */
export function parseClassOverrides(raw: unknown): Record<string, Partial<RuleSettings>> | null {
  if (!isObject(raw)) return null;
  const out: Record<string, Partial<RuleSettings>> = {};
  for (const [assetClass, v] of Object.entries(raw)) {
    if (!isObject(v)) continue;
    const o: Partial<RuleSettings> = {};
    if (RULES.includes(v.rule as AlertRule)) o.rule = v.rule as AlertRule;
    if (typeof v.window_days === 'number') o.windowDays = v.window_days;
    if (typeof v.min_days === 'number') o.minDays = v.min_days;
    out[assetClass] = o;
  }
  return out;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** `episodes` as stored. Entries that aren't episodes are dropped. */
export function parseEpisodes(raw: unknown): Episodes {
  if (!isObject(raw)) return {};
  const out: Episodes = {};
  for (const [key, v] of Object.entries(raw)) {
    if (!isObject(v) || typeof v.since !== 'string' || !DATE.test(v.since)) continue;
    out[key] = {
      since: v.since,
      emailed: v.emailed === true,
      ...(typeof v.closedOn === 'string' && DATE.test(v.closedOn) ? { closedOn: v.closedOn } : {}),
    };
  }
  return out;
}

function toAlertRow(r: Record<string, unknown>): AlertRow {
  return {
    id: String(r.id),
    portfolioId: String(r.portfolio_id),
    settings: {
      schedule: SCHEDULES.includes(r.schedule as AlertSchedule) ? (r.schedule as AlertSchedule) : 'daily',
      day: typeof r.day === 'number' ? r.day : null,
      rule: RULES.includes(r.rule as AlertRule) ? (r.rule as AlertRule) : 'persistence',
      windowDays: typeof r.window_days === 'number' ? r.window_days : 5,
      minDays: typeof r.min_days === 'number' ? r.min_days : 3,
      classOverrides: parseClassOverrides(r.class_overrides),
    },
    episodes: parseEpisodes(r.episodes),
    lastFailureNotifiedAt: typeof r.last_failure_notified_at === 'string' ? r.last_failure_notified_at : null,
  };
}

const HOLDING_COLUMNS =
  'linked_account_id, security_id, ticker, figi, kind, cusip, description, units, market_value, cost_basis, as_of';

/** A store bound to one user: the personal key's owner. */
export function alertStore(ownerId: string): AlertStore {
  const db = () => supabaseAdmin();
  return {
    async beginCronSync() {
      const { data, error } = await db().rpc('begin_cron_sync', { p_user_id: ownerId });
      if (error) throw dbError(error);
      const r = data as { run_id?: unknown; is_new?: unknown } | null;
      return { run_id: num(r?.run_id), is_new: r?.is_new === true };
    },

    async lastSynced() {
      const rows = await allRows((from, to) => db()
        .from('linked_accounts').select('id, login_id, last_synced_at').eq('user_id', ownerId)
        .order('id').range(from, to));
      return new Map(rows.map(a => [
        String(a.id),
        { lastSyncedAt: (a.last_synced_at as string | null) ?? null, loginId: String(a.login_id) },
      ]));
    },

    async portfolios() {
      const memberships = await allRows((from, to) => db()
        .from('household_members').select('household_id').eq('user_id', ownerId)
        .order('household_id').range(from, to));
      const households = memberships.map(m => String(m.household_id));
      if (households.length === 0) return [];
      const rows = await allRows((from, to) => db()
        .from('portfolios').select('id, state').in('household_id', households)
        .order('id').range(from, to));
      return rows.map(p => ({ id: String(p.id), state: p.state }));
    },

    async linked(portfolioId) {
      const assignments = await allRows((from, to) => db()
        .from('account_assignments').select('linked_account_id, account_id').eq('portfolio_id', portfolioId)
        .order('linked_account_id').range(from, to));
      if (assignments.length === 0) return { accounts: [], holdings: [] };
      const ids = assignments.map(a => String(a.linked_account_id));
      const mapped = new Map(assignments.map(a => [String(a.linked_account_id), (a.account_id as string | null) ?? null]));
      const accounts = await allRows((from, to) => db()
        .from('linked_accounts').select('id, last_synced_at').in('id', ids).order('id').range(from, to));
      // An assigned account that can't be read: never compute without it.
      if (accounts.length !== ids.length) throw new HttpError(503, 'db_unavailable');
      const holdings = await allRows((from, to) => db()
        .from('holdings').select(HOLDING_COLUMNS).in('linked_account_id', ids)
        .order('linked_account_id').order('security_id').range(from, to));
      return {
        accounts: accounts.map(a => ({
          accountId: mapped.get(String(a.id)) ?? null,
          lastSyncedAt: (a.last_synced_at as string | null) ?? null,
        })),
        holdings: holdings.map(h => ({
          ...(h as unknown as LinkedHolding),
          account_id: mapped.get(String(h.linked_account_id)) ?? null,
          units: numOrNull(h.units),
          market_value: num(h.market_value),
          cost_basis: numOrNull(h.cost_basis),
        })),
      };
    },

    async alerts() {
      const rows = await allRows((from, to) => db()
        .from('alert_checks')
        .select('id, portfolio_id, schedule, day, rule, window_days, min_days, class_overrides, episodes, last_failure_notified_at')
        .eq('user_id', ownerId).eq('enabled', true)
        .order('id').range(from, to));
      return rows.map(toAlertRow);
    },

    async snapshots(portfolioId, limit) {
      const { data, error } = await db()
        .from('portfolio_snapshots').select('snapshot_date, classes').eq('portfolio_id', portfolioId)
        .order('snapshot_date', { ascending: false }).limit(limit);
      if (error) throw dbError(error);
      return ((data ?? []) as { snapshot_date: string; classes: unknown }[]).map(s => ({
        date: s.snapshot_date,
        classes: (isObject(s.classes) ? s.classes : {}) as SnapshotClasses,
      }));
    },

    async writeSnapshot(portfolioId, row) {
      const { error } = await db().from('portfolio_snapshots').upsert({
        portfolio_id: portfolioId,
        snapshot_date: row.date,
        taken_at: row.takenAt,
        source: row.source,
        classes: row.classes,
        in_band: row.inBand,
        engine_sha: row.engineSha,
      }, { onConflict: 'portfolio_id,snapshot_date' });
      if (error) throw dbError(error);
    },

    async saveAlert(id, patch) {
      const { error } = await db().from('alert_checks').update({
        last_run_at: patch.lastRunAt,
        last_result: patch.lastResult,
        ...(patch.episodes !== undefined ? { episodes: patch.episodes } : {}),
        ...(patch.lastNotifiedAt !== undefined ? { last_notified_at: patch.lastNotifiedAt } : {}),
        ...(patch.lastFailureNotifiedAt !== undefined ? { last_failure_notified_at: patch.lastFailureNotifiedAt } : {}),
      }).eq('id', id).eq('user_id', ownerId);
      if (error) throw dbError(error);
    },

    async ownerEmail() {
      const { data, error } = await db().auth.admin.getUserById(ownerId);
      if (error) throw new HttpError(503, 'db_unavailable');
      const email = data.user?.email;
      return typeof email === 'string' && email !== '' ? email : null;
    },
  };
}
