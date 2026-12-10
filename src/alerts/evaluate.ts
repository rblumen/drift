// Drift alert rules (spec-account-linking §5.13). Pure: no I/O, no clock.
//
// An alert fires when a class has STAYED outside its band, not on a one-day
// swing. `evaluateAlert` reads the daily snapshots (§5.14) and the episodes
// already open, and returns the episodes as they now stand and whether to send
// the one email. "Today" is the date of the latest snapshot: the caller runs
// this only after it has written the day's snapshot.
//
// Per class and direction (over or under):
//   * the latest snapshot must be out of band in that direction, whatever the rule;
//   * `persistence`: out of band in that direction on at least `minDays` of the
//     last `windowDays` snapshots;
//   * `average`: the mean drift over the last `windowDays` snapshots is beyond the
//     latest band in that direction, once `minDays` snapshots exist;
//   * `instant`: the latest snapshot alone.
// Days are snapshot days. A day with no snapshot (a failed sync, a weekend) is
// not in the list, so it counts neither for nor against.
//
// Episodes: the first time a rule fires for a class and direction an episode
// opens. It is emailed once: at once on a `daily` schedule, otherwise on the
// first run on or after the next scheduled day. It closes when that class's
// latest snapshot is no longer out of band in that direction, and only then can
// the same class and direction alert again. The next episode counts only the
// days after that close, so a class hovering at the edge of its band does not
// email every time it dips back in for a day.

import type {
  AlertEvaluation,
  AlertSettings,
  Direction,
  DriftSnapshot,
  Episode,
  Episodes,
  RuleSettings,
  SnapshotClass,
} from './types.js';

const DIRECTIONS: readonly Direction[] = ['over', 'under'];
const DAY_MS = 86_400_000;

/** The key an episode is stored under. */
export function episodeKey(assetClass: string, direction: Direction): string {
  return `${assetClass}:${direction}`;
}

/** Days since the epoch for a `YYYY-MM-DD` date, or null if it isn't one. */
function dayNumber(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (m === null) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(ms);
  // Reject dates Date.UTC rolled over (2026-02-31).
  if (d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
  return Math.round(ms / DAY_MS);
}

/** One snapshot per valid date, oldest first. A later entry for a date wins. */
function byDate(snapshots: readonly DriftSnapshot[]): DriftSnapshot[] {
  const latest = new Map<string, DriftSnapshot>();
  for (const s of snapshots) {
    if (dayNumber(s.date) !== null) latest.set(s.date, s);
  }
  return [...latest.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

const positiveInt = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback;

/** The rule settings for one class: the alert's own, with that class's overrides. */
export function ruleFor(settings: AlertSettings, assetClass: string): RuleSettings {
  const o = settings.classOverrides?.[assetClass] ?? {};
  const rule = o.rule ?? settings.rule;
  const windowDays = positiveInt(o.windowDays, positiveInt(settings.windowDays, 1));
  const minDays = Math.min(positiveInt(o.minDays, positiveInt(settings.minDays, 1)), windowDays);
  return { rule, windowDays, minDays };
}

const stateOf = (c: SnapshotClass | undefined) => c?.state ?? 'in';

/** Whether the rule is met for one class and direction. `days` is oldest first
 *  and not empty. */
function ruleMet(days: readonly DriftSnapshot[], assetClass: string, direction: Direction, rule: RuleSettings): boolean {
  const latest = days[days.length - 1].classes[assetClass];
  if (stateOf(latest) !== direction) return false;
  if (rule.rule === 'instant') return true;

  const window = days.slice(-rule.windowDays);
  if (window.length < rule.minDays) return false; // too little history yet: wait
  if (rule.rule === 'persistence') {
    return window.filter(d => stateOf(d.classes[assetClass]) === direction).length >= rule.minDays;
  }
  const mean = window.reduce((sum, d) => sum + (d.classes[assetClass]?.drift ?? 0), 0) / window.length;
  const band = latest?.tolerance ?? 0;
  return direction === 'over' ? mean > band : mean < -band;
}

/** Whether a scheduled day falls between the day an episode opened and today,
 *  both included. A scheduled day the run missed (a weekend, a failed sync)
 *  is caught by the first run after it. */
export function emailDue(settings: Pick<AlertSettings, 'schedule' | 'day'>, since: string, today: string): boolean {
  if (settings.schedule === 'daily') return true;
  const from = dayNumber(since);
  const to = dayNumber(today);
  if (from === null || to === null || to < from) return false;
  for (let n = to; n >= from && n > to - 32; n--) {
    const d = new Date(n * DAY_MS);
    if (settings.schedule === 'weekly') {
      if (d.getUTCDay() === (settings.day ?? 1)) return true;
    } else if (d.getUTCDate() === (settings.day ?? 1)) {
      return true;
    }
  }
  // An episode open for more than a month has passed a scheduled day.
  return to - from >= 32;
}

/**
 * Evaluate one alert against its portfolio's drift history.
 *
 * @param snapshots The portfolio's daily snapshots, in any order. Only those the
 *   rule windows reach are read.
 * @param settings  The alert's schedule and rule.
 * @param episodes  The episodes open after the previous evaluation.
 */
export function evaluateAlert(
  snapshots: readonly DriftSnapshot[],
  settings: AlertSettings,
  episodes: Episodes,
): AlertEvaluation {
  const days = byDate(snapshots);
  if (days.length === 0) {
    return { episodes: { ...episodes }, email: false, toEmail: [], opened: [], closed: [], result: 'waiting' };
  }
  const latest = days[days.length - 1];
  const today = latest.date;

  const next: Episodes = {};
  const opened: string[] = [];
  const closed: string[] = [];

  // Open episodes stay open while their class is still out of band that way.
  // One that closes is kept, marked with the day it closed, until that day
  // leaves its rule's window (see below).
  for (const [key, episode] of Object.entries(episodes)) {
    const split = key.lastIndexOf(':');
    if (split <= 0) continue;
    const assetClass = key.slice(0, split);
    const direction = key.slice(split + 1);
    if (episode.closedOn !== undefined) {
      const window = days.slice(-ruleFor(settings, assetClass).windowDays);
      if (window[0].date <= episode.closedOn) next[key] = { ...episode };
    } else if (stateOf(latest.classes[assetClass]) === direction) {
      next[key] = { ...episode };
    } else {
      next[key] = { ...episode, closedOn: today };
      closed.push(key);
    }
  }

  // Classes in any snapshot the windows can reach, so the order is stable.
  const classes = new Set<string>();
  for (const d of days) for (const ac of Object.keys(d.classes)) classes.add(ac);
  for (const assetClass of [...classes].sort()) {
    const rule = ruleFor(settings, assetClass);
    for (const direction of DIRECTIONS) {
      const key = episodeKey(assetClass, direction);
      const previous: Episode | undefined = next[key];
      if (previous !== undefined && previous.closedOn === undefined) continue;
      // After an episode closes, only the days since count towards the next
      // one. Otherwise one day back in band would close it and the very next
      // day out would email again, on the strength of days already reported.
      const since = previous?.closedOn;
      const counted = since === undefined ? days : days.filter(d => d.date > since);
      if (counted.length > 0 && ruleMet(counted, assetClass, direction, rule)) {
        next[key] = { since: today, emailed: false };
        opened.push(key);
      }
    }
  }

  const open = Object.entries(next).filter(([, e]) => e.closedOn === undefined);
  const toEmail = open
    .filter(([, e]) => !e.emailed && emailDue(settings, e.since, today))
    .map(([key]) => key);

  const anyOut = Object.values(latest.classes).some(c => c.state !== 'in');
  const result = open.length > 0 ? 'drift' : anyOut ? 'waiting' : 'in_band';
  return { episodes: next, email: toEmail.length > 0, toEmail, opened, closed, result };
}

/** The episodes with `keys` marked as emailed. Call it after the email is sent,
 *  so a failed send is tried again on the next run. */
export function markEmailed(episodes: Episodes, keys: readonly string[]): Episodes {
  const out: Episodes = {};
  for (const [key, episode] of Object.entries(episodes)) {
    out[key] = keys.includes(key) ? { ...episode, emailed: true } : { ...episode };
  }
  return out;
}

/** The episodes still open: the ones the portfolio is drifting in now. */
export function openEpisodes(episodes: Episodes): Episodes {
  return Object.fromEntries(Object.entries(episodes).filter(([, e]) => e.closedOn === undefined));
}
