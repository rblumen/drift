// GET or POST /api/v1/cron/alerts (spec-account-linking §5.13, §5.14, §6).
//
// The daily drift check. Vercel Cron calls it on weekdays with
// `Authorization: Bearer <CRON_SECRET>` (as a GET; POST is accepted for a run by
// hand). Alpha and beta: it works for one user, the personal key's owner
// (SNAPTRADE_PERSONAL_OWNER, §6.4), whose ID comes from configuration.
//
// 1. Sync the owner's linked logins as a `cron` run (same lease and same code as a
//    manual sync), unless linking is off or every portfolio has automatic syncs
//    turned off. If a sync is already running, the stored holdings are used.
// 2. For each portfolio of the owner's households: compose positions, run the
//    engine (D14), and write the day's snapshot: weights, targets and bands
//    only. A portfolio with linked accounts gets NO snapshot on a day the sync
//    failed, so stale holdings never count as a day in or out of band.
// 3. For each of the owner's enabled alerts: evaluate the rule on the
//    snapshots and send the one fixed email when an episode is due. On a
//    failed day, send the "couldn't finish" email instead, at most once a week
//    per alert.
//
// The day is the US Eastern calendar date. Weekends are skipped. A market
// holiday on a weekday gets a snapshot like any other day.
//
// Nothing here logs holdings, and the response carries counts and fixed codes
// only. Emails are fixed text (api/_lib/email.ts).
//
// Responses: 200 { ok, date, sync, portfolios, snapshots, alerts, emails, errors }
//            | 200 { ok, skipped } | 401 cron_unauthorized | 503 db_unavailable.

import { evaluateAlert, markEmailed, ruleFor } from '../../../src/alerts/evaluate.js';
import { portfolioSnapshot } from '../../../src/alerts/portfolioDrift.js';
import { snapshotDate } from '../../../src/alerts/snapshot.js';
import { syncTimes } from '../../../src/ingest/compose.js';
import { appStateSchema, type AppState } from '../../../src/ingest/schema.js';
import { alertStore, type AlertRow, type AlertStore } from '../../_lib/alertStore.js';
import { bearerToken } from '../../_lib/auth.js';
import { brokerageWriter, type BrokerageWriter } from '../../_lib/brokerageWriter.js';
import { isCronRequest } from '../../_lib/cronAuth.js';
import { sendAlertEmail, type AlertEmailKind } from '../../_lib/email.js';
import { env } from '../../_lib/env.js';
import { HttpError } from '../../_lib/errors.js';
import { handler, json, type RequestContext } from '../../_lib/handler.js';
import { createSnapTradeApi, snaptradeMode, type SnapTradeApi, type SnapTradeMode } from '../../_lib/snaptrade.js';
import { performSync } from '../snaptrade/sync.js';

export interface AlertCronDeps {
  cronSecret(): string | undefined;
  mode(): SnapTradeMode | null;
  personalOwner(): string | undefined;
  api(): SnapTradeApi;
  /** Writes synced rows for the owner (secret key). */
  writer(ownerId: string): BrokerageWriter;
  store(ownerId: string): AlertStore;
  sendEmail(to: string, kind: AlertEmailKind): Promise<boolean>;
  /** Milliseconds. */
  now(): number;
  sha(): string;
}

/** How the day's sync went. `off`: linking isn't configured or automatic syncs
 *  are turned off. `busy`: another sync held the lease. */
export type CronSync = 'off' | 'busy' | 'ok' | 'partial' | 'error';

/** Sync results that leave the stored holdings as current as they can be: an
 *  unsupported position left out, data no newer than what is stored, a removed
 *  connection SnapTrade hasn't finished deleting. Anything else (a login that
 *  needs re-authentication, an account not read, the time budget) means some
 *  holdings may be stale, and the day is not recorded. */
const CURRENT_ENOUGH: ReadonlySet<string | null> = new Set([null, 'positions_skipped', 'stale_data', 'removal_pending']);

/** The "couldn't finish" email goes out at most this often per alert (§5.13). */
export const FAILURE_EMAIL_EVERY_MS = 7 * 86_400_000;
/** The most snapshots one evaluation reads (the table's own cap on a window). */
const MAX_WINDOW = 366;

function isWeekend(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/** The largest window any of the alert's rules can ask for. */
function windowFor(alert: AlertRow): number {
  const overrides = Object.keys(alert.settings.classOverrides ?? {});
  const widest = Math.max(alert.settings.windowDays, ...overrides.map(ac => ruleFor(alert.settings, ac).windowDays));
  return Math.min(Math.max(widest, 1), MAX_WINDOW);
}

export function createAlertCronHandler(deps: AlertCronDeps) {
  return async (request: Request, ctx: RequestContext): Promise<Response> => {
    let token: string | null = null;
    try {
      token = bearerToken(request);
    } catch {
      // Malformed header: unauthorized, below.
    }
    if (!isCronRequest(token, deps.cronSecret())) throw new HttpError(401, 'cron_unauthorized');

    const now = deps.now();
    const takenAt = new Date(now).toISOString();
    const date = snapshotDate(new Date(now));
    if (isWeekend(date)) return json({ ok: true, skipped: 'weekend' });

    const ownerId = deps.personalOwner();
    if (ownerId === undefined) return json({ ok: true, skipped: 'no_owner' });
    ctx.setUserId(ownerId);
    const store = deps.store(ownerId);

    const [stored, alerts] = await Promise.all([store.portfolios(), store.alerts()]);
    const portfolios = stored.map(p => {
      const parsed = appStateSchema.safeParse(p.state);
      return { id: p.id, state: parsed.success ? (parsed.data as AppState) : null };
    });

    // ── 1. Sync ────────────────────────────────────────────────────────────
    let sync: CronSync = 'off';
    let syncFailed = false;
    const wantsSync = deps.mode() === 'personal'
      && portfolios.some(p => p.state !== null && p.state.linking?.autoSync !== false);
    if (wantsSync) {
      const run = await store.beginCronSync();
      if (!run.is_new) {
        sync = 'busy';
      } else {
        const writer = deps.writer(ownerId);
        let calls = 0;
        try {
          const outcome = await performSync({
            api: deps.api(),
            writer,
            lastSynced: () => store.lastSynced(),
            now: deps.now,
            started: now,
            onCall: n => { calls += n; },
          });
          sync = outcome.status;
          syncFailed = outcome.status === 'error' || !CURRENT_ENOUGH.has(outcome.errorCode);
          const finish = () =>
            writer.finishSync(run.run_id, outcome.status, outcome.accountsSynced, outcome.snaptradeCalls, outcome.errorCode);
          // If this fails twice the lease expires on its own.
          await finish().catch(finish).catch(() => undefined);
        } catch (err) {
          sync = 'error';
          syncFailed = true;
          const code = err instanceof HttpError ? err.code : 'internal_error';
          await writer.finishSync(run.run_id, 'error', 0, calls, code).catch(() => undefined);
        }
      }
    }

    // ── 2. Snapshots ───────────────────────────────────────────────────────
    type Outcome = 'written' | 'empty' | 'failed';
    const outcomes = new Map<string, Outcome>();
    let errors = 0;
    for (const p of portfolios) {
      try {
        if (p.state === null) throw new HttpError(500, 'state_invalid');
        const linked = await store.linked(p.id);
        const hasLinked = linked.accounts.some(a => a.accountId !== null);
        if (hasLinked && syncFailed) {
          outcomes.set(p.id, 'failed');
          continue;
        }
        const body = portfolioSnapshot(p.state, linked.holdings, syncTimes(linked.accounts));
        if (body === null) {
          outcomes.set(p.id, 'empty');
          continue;
        }
        await store.writeSnapshot(p.id, {
          date, takenAt, classes: body.classes, inBand: body.inBand, engineSha: deps.sha(),
        });
        outcomes.set(p.id, 'written');
      } catch {
        // One portfolio's failure doesn't stop the others. No detail is kept:
        // an engine or parse error could quote holdings.
        outcomes.set(p.id, 'failed');
        errors++;
      }
    }

    // ── 3. Alerts ──────────────────────────────────────────────────────────
    let emailAddress: string | null | undefined;
    const send = async (kind: AlertEmailKind): Promise<boolean> => {
      try {
        if (emailAddress === undefined) emailAddress = await store.ownerEmail();
        return emailAddress !== null && await deps.sendEmail(emailAddress, kind);
      } catch {
        return false;
      }
    };

    let emails = 0;
    let evaluated = 0;
    for (const alert of alerts) {
      const outcome = outcomes.get(alert.portfolioId);
      if (outcome === undefined) continue; // not a portfolio of the owner's households any more
      try {
        if (outcome === 'failed') {
          const last = alert.lastFailureNotifiedAt === null ? NaN : Date.parse(alert.lastFailureNotifiedAt);
          const due = Number.isNaN(last) || now - last >= FAILURE_EMAIL_EVERY_MS;
          const sent = due && await send('failure');
          if (sent) emails++;
          await store.saveAlert(alert.id, {
            lastRunAt: takenAt, lastResult: 'error', ...(sent ? { lastFailureNotifiedAt: takenAt } : {}),
          });
        } else if (outcome === 'empty') {
          await store.saveAlert(alert.id, { lastRunAt: takenAt, lastResult: 'waiting' });
        } else {
          const snapshots = await store.snapshots(alert.portfolioId, windowFor(alert));
          const result = evaluateAlert(snapshots, alert.settings, alert.episodes);
          const sent = result.email && await send('drift');
          if (sent) emails++;
          await store.saveAlert(alert.id, {
            lastRunAt: takenAt,
            lastResult: result.result,
            // Marked only once the email has gone, so a failed send is retried.
            episodes: sent ? markEmailed(result.episodes, result.toEmail) : result.episodes,
            ...(sent ? { lastNotifiedAt: takenAt } : {}),
          });
          if (result.email && !sent) errors++;
        }
        evaluated++;
      } catch {
        errors++;
      }
    }

    const snapshots = [...outcomes.values()].filter(o => o === 'written').length;
    if (errors > 0) ctx.setErrorCode('alerts_partial');
    else if (syncFailed) ctx.setErrorCode('sync_failed');
    return json({
      ok: errors === 0 && !syncFailed,
      date,
      sync,
      portfolios: portfolios.length,
      snapshots,
      alerts: evaluated,
      emails,
      errors,
    });
  };
}

export const defaultAlertCronDeps: AlertCronDeps = {
  cronSecret: () => env.cronSecret(),
  mode: () => snaptradeMode(),
  personalOwner: () => env.snaptradePersonalOwner(),
  api: () => createSnapTradeApi(),
  writer: ownerId => brokerageWriter(ownerId),
  store: ownerId => alertStore(ownerId),
  sendEmail: (to, kind) => sendAlertEmail(to, kind),
  now: () => Date.now(),
  sha: () => env.gitShaShort(),
};

export const alertCronRoute = handler(
  { route: 'cron.alerts', methods: ['GET', 'POST'] },
  createAlertCronHandler(defaultAlertCronDeps),
);

export default { fetch: alertCronRoute };
