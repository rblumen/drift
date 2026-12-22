import { describe, it, expect } from 'vitest';
import { emailDue, episodeKey, evaluateAlert, markEmailed, openEpisodes, ruleFor } from './evaluate';
import type { AlertSettings, ClassState, DriftSnapshot, Episodes } from './types';

// Synthetic sequences only. One class unless a test says otherwise: target 10%,
// band ±2 points; 'over' sits at 13%, 'under' at 7%, 'in' at 10%.
const BAND = 0.02;
const DRIFT: Record<ClassState, number> = { over: 0.03, in: 0, under: -0.03 };

function cls(state: ClassState, drift = DRIFT[state]) {
  return { weight: 0.1 + drift, target: 0.1, tolerance: BAND, drift, state };
}

/** Weekdays from Monday 2026-01-05, skipping weekends, as the cron would. */
function weekdays(count: number, start = '2026-01-05'): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  while (out.length < count) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** One snapshot per weekday for class US_LARGE, from a string of o / i / u. */
function seq(states: string, start?: string): DriftSnapshot[] {
  const map: Record<string, ClassState> = { o: 'over', i: 'in', u: 'under' };
  return weekdays(states.length, start).map((date, n) => ({
    date,
    classes: { US_LARGE: cls(map[states[n]]) },
  }));
}

const daily: AlertSettings = { schedule: 'daily', day: null, rule: 'persistence', windowDays: 5, minDays: 3 };
const OVER = episodeKey('US_LARGE', 'over');
const UNDER = episodeKey('US_LARGE', 'under');

/** Run the alert once per day, as the cron does, marking emails as sent. */
function run(snapshots: DriftSnapshot[], settings: AlertSettings, start: Episodes = {}) {
  let episodes = start;
  const emails: string[] = [];
  const results: string[] = [];
  for (let n = 1; n <= snapshots.length; n++) {
    const r = evaluateAlert(snapshots.slice(0, n), settings, episodes);
    episodes = r.email ? markEmailed(r.episodes, r.toEmail) : r.episodes;
    if (r.email) emails.push(snapshots[n - 1].date);
    results.push(r.result);
  }
  return { episodes, emails, results };
}

describe('evaluateAlert: persistence (3 of 5)', () => {
  it('stays quiet on a one-day spike', () => {
    const { emails, episodes, results } = run(seq('iioii'), daily);
    expect(emails).toEqual([]);
    expect(episodes).toEqual({});
    expect(results).toEqual(['in_band', 'in_band', 'waiting', 'in_band', 'in_band']);
  });

  it('fires on the third out-of-band day of five, not before', () => {
    const days = seq('iiooo');
    const { emails, episodes } = run(days, daily);
    expect(emails).toEqual([days[4].date]);
    expect(episodes).toEqual({ [OVER]: { since: days[4].date, emailed: true } });
  });

  it('counts out-of-band days that are not in a row', () => {
    const days = seq('oioio');
    expect(run(days, daily).emails).toEqual([days[4].date]);
  });

  it('needs the latest day out of band, however many earlier days were', () => {
    const r = evaluateAlert(seq('ooooi'), daily, {});
    expect(r).toMatchObject({ email: false, episodes: {}, result: 'in_band' });
  });

  it('does not fire when the direction alternates', () => {
    const { emails, episodes, results } = run(seq('ououo'), { ...daily, minDays: 4 });
    expect(emails).toEqual([]);
    expect(episodes).toEqual({});
    expect(results.every(r => r === 'waiting')).toBe(true);
  });

  it('counts each direction on its own', () => {
    // Three unders in the last five, the latest under: fires under, never over.
    const r = evaluateAlert(seq('ouuou'), daily, {});
    expect(r.opened).toEqual([UNDER]);
  });

  it('waits while there are fewer snapshots than min_days', () => {
    const { emails, results } = run(seq('oo'), daily);
    expect(emails).toEqual([]);
    expect(results).toEqual(['waiting', 'waiting']);
  });

  it('skips missing days: they count neither for nor against', () => {
    // Mon over, Tue missing, Wed over, Thu missing, Fri over.
    const all = seq('ooooo');
    const withGaps = [all[0], all[2], all[4]];
    const r = evaluateAlert(withGaps, daily, {});
    expect(r.opened).toEqual([OVER]);
    // The window is the last five SNAPSHOTS, so an old out-of-band day still
    // counts when the days between are missing.
    const sparse = [...seq('o', '2026-01-05'), ...seq('o', '2026-01-19'), ...seq('o', '2026-02-02')];
    expect(evaluateAlert(sparse, daily, {}).opened).toEqual([OVER]);
  });

  it('ignores the order snapshots arrive in, and keeps the later of two for a day', () => {
    const days = seq('iiooo');
    const shuffled = [days[3], days[0], days[4], days[2], days[1]];
    expect(evaluateAlert(shuffled, daily, {}).opened).toEqual([OVER]);
    const replaced = [...days, { date: days[4].date, classes: { US_LARGE: cls('in') } }];
    expect(evaluateAlert(replaced, daily, {}).opened).toEqual([]);
  });
});

describe('evaluateAlert: episodes', () => {
  it('emails once per episode, then re-arms after a return to band', () => {
    // Fires on day 3, closes on day 8, and needs three NEW days out to fire again.
    const days = seq('ooooooo' + 'i' + 'ooo');
    const { emails, episodes } = run(days, daily);
    expect(emails).toEqual([days[2].date, days[10].date]);
    expect(episodes).toEqual({ [OVER]: { since: days[10].date, emailed: true } });
  });

  it('does not email again the day after a one-day dip back into band', () => {
    // Hovering at the edge: out, in for a day, out again, over and over.
    // Counting old days, every return would email (days 3, 5, 8 and 11).
    // Counting only days since the close, the second email waits for three
    // new days out (day 8), and the run ends two days short of a third.
    const days = seq('ooo' + 'ioo' + 'ioo' + 'ioo');
    expect(run(days, daily).emails).toEqual([days[2].date, days[7].date]);
  });

  it('forgets a closed episode once its close has left the window', () => {
    const days = seq('ooo' + 'iiiii');
    const steps = days.map((_, n) => n + 1);
    let episodes: Episodes = {};
    const kept: boolean[] = [];
    for (const n of steps) {
      const r = evaluateAlert(days.slice(0, n), daily, episodes);
      episodes = markEmailed(r.episodes, r.toEmail);
      kept.push(OVER in episodes);
    }
    // Open on days 3; closed on day 4 and remembered through day 8 (the window
    // of five still reaches day 4); gone would be day 9.
    expect(kept).toEqual([false, false, true, true, true, true, true, true]);
    const later = evaluateAlert([...days, ...seq('i', '2026-01-15')], daily, episodes);
    expect(later.episodes).toEqual({});
  });

  it('reports what opened and closed', () => {
    const days = seq('oooi');
    const open = evaluateAlert(days.slice(0, 3), daily, {});
    expect(open).toMatchObject({ opened: [OVER], closed: [], email: true, toEmail: [OVER], result: 'drift' });
    const shut = evaluateAlert(days, daily, markEmailed(open.episodes, open.toEmail));
    expect(shut).toMatchObject({ opened: [], closed: [OVER], email: false, result: 'in_band' });
    expect(shut.episodes).toEqual({ [OVER]: { since: days[2].date, emailed: true, closedOn: days[3].date } });
    expect(openEpisodes(shut.episodes)).toEqual({});
  });

  it('closes an episode when the class swings to the other side', () => {
    const days = seq('ooou');
    const r = evaluateAlert(days, daily, { [OVER]: { since: days[2].date, emailed: true } });
    expect(r.closed).toEqual([OVER]);
    expect(openEpisodes(r.episodes)).toEqual({});
    expect(r.result).toBe('waiting');
  });

  it('leaves episodes unmarked until markEmailed, so a failed send is retried', () => {
    const days = seq('oooo');
    const first = evaluateAlert(days.slice(0, 3), daily, {});
    expect(first.episodes[OVER].emailed).toBe(false);
    // The send failed: the same episodes go back in the next day.
    const second = evaluateAlert(days, daily, first.episodes);
    expect(second.email).toBe(true);
    expect(second.opened).toEqual([]);
    expect(second.episodes[OVER].since).toBe(days[2].date);
  });

  it('does not mutate the episodes it is given', () => {
    const before: Episodes = { [OVER]: { since: '2026-01-07', emailed: false } };
    const copy = structuredClone(before);
    const r = evaluateAlert(seq('oooo'), daily, before);
    markEmailed(r.episodes, r.toEmail);
    expect(before).toEqual(copy);
  });

  it('tracks classes separately and sends one email for several', () => {
    const dates = weekdays(3);
    const days: DriftSnapshot[] = dates.map(date => ({
      date,
      classes: { US_LARGE: cls('over'), BONDS: cls('under'), CASH: cls('in') },
    }));
    const r = evaluateAlert(days, daily, {});
    expect(r.opened).toEqual([episodeKey('BONDS', 'under'), OVER]);
    expect(r.email).toBe(true);
    expect(r.toEmail).toHaveLength(2);
  });

  it('treats a class missing from a snapshot as in band', () => {
    const days = seq('ooo');
    days[1] = { date: days[1].date, classes: {} };
    expect(evaluateAlert(days, daily, {}).opened).toEqual([]);
    // And a class that vanishes closes its episode.
    days[2] = { date: days[2].date, classes: {} };
    expect(evaluateAlert(days, daily, { [OVER]: { since: days[0].date, emailed: true } }).closed).toEqual([OVER]);
  });

  it('returns the episodes unchanged when there is no history', () => {
    const before: Episodes = { [OVER]: { since: '2026-01-07', emailed: true } };
    expect(evaluateAlert([], daily, before)).toMatchObject({ episodes: before, email: false, result: 'waiting' });
    expect(evaluateAlert([{ date: 'not-a-date', classes: {} }], daily, {}).result).toBe('waiting');
  });
});

describe('evaluateAlert: other rules', () => {
  it('instant fires on the first out-of-band day', () => {
    const days = seq('io');
    const { emails } = run(days, { ...daily, rule: 'instant' });
    expect(emails).toEqual([days[1].date]);
  });

  it('average fires when the mean drift over the window is beyond the band', () => {
    const settings: AlertSettings = { ...daily, rule: 'average' };
    const dates = weekdays(5);
    const at = (drifts: number[]): DriftSnapshot[] => drifts.map((d, n) => ({
      date: dates[n],
      classes: { US_LARGE: cls(d > BAND ? 'over' : d < -BAND ? 'under' : 'in', d) },
    }));
    // Mean 0.026 > 0.02, latest over.
    expect(evaluateAlert(at([0.03, 0.01, 0.03, 0.03, 0.03]), settings, {}).opened).toEqual([OVER]);
    // One spike: mean 0.014, latest over, quiet.
    expect(evaluateAlert(at([0.01, 0.01, 0.01, 0.01, 0.03]), settings, {})).toMatchObject({ opened: [], result: 'waiting' });
    // Mean beyond the band but the latest day back in band: quiet.
    expect(evaluateAlert(at([0.05, 0.05, 0.05, 0.05, 0.01]), settings, {}).opened).toEqual([]);
    // Under: mean −0.026.
    expect(evaluateAlert(at([-0.03, -0.01, -0.03, -0.03, -0.03]), settings, {}).opened).toEqual([UNDER]);
    // Too little history: waits, even though the mean of two is beyond the band.
    expect(evaluateAlert(at([0.05, 0.05]), settings, {}).opened).toEqual([]);
  });

  it('applies class overrides', () => {
    const settings: AlertSettings = { ...daily, classOverrides: { US_LARGE: { windowDays: 10, minDays: 6 } } };
    const days = seq('oooooo');
    expect(run(days, settings).emails).toEqual([days[5].date]);
    expect(ruleFor(settings, 'US_LARGE')).toEqual({ rule: 'persistence', windowDays: 10, minDays: 6 });
    expect(ruleFor(settings, 'BONDS')).toEqual({ rule: 'persistence', windowDays: 5, minDays: 3 });
  });

  it('keeps min_days within the window and ignores unusable numbers', () => {
    expect(ruleFor({ ...daily, windowDays: 2, minDays: 3 }, 'X')).toMatchObject({ windowDays: 2, minDays: 2 });
    expect(ruleFor({ ...daily, classOverrides: { X: { windowDays: 0, minDays: Number.NaN } } }, 'X'))
      .toMatchObject({ windowDays: 5, minDays: 3 });
  });
});

describe('schedules', () => {
  // 2026-01-05 is a Monday.
  it('weekly: holds the email for the scheduled weekday', () => {
    const friday: AlertSettings = { ...daily, schedule: 'weekly', day: 5 };
    const days = seq('ooooo' + 'ooooo');
    // Fires Wednesday; emailed that Friday, once.
    expect(run(days, friday).emails).toEqual([days[4].date]);
  });

  it('weekly: a weekend day is caught by the next run', () => {
    const sunday: AlertSettings = { ...daily, schedule: 'weekly', day: 0 };
    const days = seq('ooooo' + 'oo');
    // Fires Wed 7th; Sunday the 11th has no run; emailed Monday the 12th.
    expect(run(days, sunday).emails).toEqual(['2026-01-12']);
  });

  it('weekly: an episode that closes before its day is never emailed', () => {
    const friday: AlertSettings = { ...daily, schedule: 'weekly', day: 5 };
    expect(run(seq('oooi' + 'i'), friday).emails).toEqual([]);
  });

  it('monthly: emails on the first run on or after the day of the month', () => {
    const tenth: AlertSettings = { ...daily, schedule: 'monthly', day: 10 };
    // 2026-01-10 is a Saturday. Fires Wed 7th; emailed Mon 12th.
    expect(run(seq('ooooo' + 'ooooo'), tenth).emails).toEqual(['2026-01-12']);
    // Opened after the 10th: waits for next month's.
    const late = seq('o'.repeat(25), '2026-01-12');
    expect(run(late, tenth).emails).toEqual(['2026-02-10']);
  });

  it('emailDue', () => {
    expect(emailDue({ schedule: 'daily', day: null }, '2026-01-07', '2026-01-07')).toBe(true);
    // Null day: Monday, or the 1st.
    expect(emailDue({ schedule: 'weekly', day: null }, '2026-01-06', '2026-01-09')).toBe(false);
    expect(emailDue({ schedule: 'weekly', day: null }, '2026-01-06', '2026-01-12')).toBe(true);
    expect(emailDue({ schedule: 'monthly', day: null }, '2026-01-06', '2026-01-30')).toBe(false);
    expect(emailDue({ schedule: 'monthly', day: null }, '2026-01-06', '2026-02-02')).toBe(true);
    // A scheduled Monday that was a market holiday (no run) is caught by Tuesday's run.
    expect(emailDue({ schedule: 'weekly', day: 1 }, '2027-01-15', '2027-01-19')).toBe(true); // Jan 18: MLK Day
    // The day an episode opens counts.
    expect(emailDue({ schedule: 'weekly', day: 3 }, '2026-01-07', '2026-01-07')).toBe(true);
    // Bad or reversed dates are never due.
    expect(emailDue({ schedule: 'weekly', day: 3 }, '2026-02-31', '2026-03-10')).toBe(false);
    expect(emailDue({ schedule: 'weekly', day: 3 }, '2026-01-20', '2026-01-07')).toBe(false);
    // A very old episode is due.
    expect(emailDue({ schedule: 'monthly', day: 15 }, '2025-06-01', '2026-01-07')).toBe(true);
  });
});
