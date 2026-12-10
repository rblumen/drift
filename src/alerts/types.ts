// Shared shapes for drift history and alerts (spec-account-linking §4.2, §5.13, §5.14).
//
// Everything here is weights only: no dollar values, prices, tickers or account
// names. A snapshot is what `portfolio_snapshots.classes` stores, and the alert
// rules read nothing else.

/** Where a class sits against its band on one day. */
export type ClassState = 'under' | 'in' | 'over';

/** A direction a class can be out of band in. */
export type Direction = 'over' | 'under';

/** One asset class on one day (`portfolio_snapshots.classes[<class>]`). */
export interface SnapshotClass {
  /** Share of the household, 0–1. */
  weight: number;
  target: number;
  /** The effective band half-width that day. */
  tolerance: number;
  /** weight − target (signed). */
  drift: number;
  state: ClassState;
}

/** Per asset class, keyed by the engine's class ID. A class with no weight and
 *  no target that day is left out, which reads as in band with no drift. */
export type SnapshotClasses = Record<string, SnapshotClass>;

/** One day of drift history. */
export interface DriftSnapshot {
  /** Calendar date, `YYYY-MM-DD`. */
  date: string;
  classes: SnapshotClasses;
}

export type AlertRule = 'instant' | 'persistence' | 'average';
export type AlertSchedule = 'daily' | 'weekly' | 'monthly';

/** How a rule decides that drift has lasted (§5.13). */
export interface RuleSettings {
  rule: AlertRule;
  /** N: how many of the latest snapshots the rule looks at. */
  windowDays: number;
  /** M: how many of those must be out of band (and the fewest the rule needs
   *  before it decides anything). */
  minDays: number;
}

export interface AlertSettings extends RuleSettings {
  /** When an open episode may be emailed. */
  schedule: AlertSchedule;
  /** Weekday 0–6, Sunday first (weekly), or day of month 1–28 (monthly). Null
   *  means Monday, or the 1st. Ignored for `daily`. */
  day: number | null;
  /** Per-class replacements for the rule settings, e.g. a longer window for a
   *  volatile class. */
  classOverrides?: Record<string, Partial<RuleSettings>> | null;
}

/** A stretch of lasting drift in one class and direction (§5.13). */
export interface Episode {
  /** The snapshot date the rule first fired, `YYYY-MM-DD`. */
  since: string;
  /** Whether its one email has gone out. */
  emailed: boolean;
  /** The snapshot date it closed, once it has. A closed episode is kept until
   *  that date leaves the rule's window, so the next episode for the same class
   *  and direction counts only the days after it. */
  closedOn?: string;
}

/** Episodes, keyed `<class>:<direction>` (`alert_checks.episodes`): the open
 *  ones, and any closed too recently to forget. */
export type Episodes = Record<string, Episode>;

/** `alert_checks.last_result`, minus `error`, which only the caller can know. */
export type AlertResult = 'in_band' | 'drift' | 'waiting';

export interface AlertEvaluation {
  /** Episodes after this evaluation. Ones about to be emailed still say
   *  `emailed: false`: call `markEmailed` once the email has really gone. */
  episodes: Episodes;
  /** Send the one neutral email now. */
  email: boolean;
  /** Keys of the episodes that email covers. */
  toEmail: string[];
  /** Keys of episodes opened by this evaluation. */
  opened: string[];
  /** Keys of episodes closed by this evaluation. */
  closed: string[];
  result: AlertResult;
}
