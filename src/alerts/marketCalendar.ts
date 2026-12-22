// src/alerts/marketCalendar.ts — which days the US stock market is open, for
// the daily drift check (spec-account-linking §5.13). Pure; no imports.
//
// A drift snapshot on a closed day would repeat the day before, and the alert
// rules count snapshots ("3 of the last 5"), so a holiday would count twice.
// The check therefore runs on trading days only.
//
// The NYSE's full-day closures, by rule:
//   New Year's Day, Martin Luther King Jr. Day (3rd Monday in January),
//   Washington's Birthday (3rd Monday in February), Good Friday,
//   Memorial Day (last Monday in May), Juneteenth (from 2022),
//   Independence Day, Labor Day (1st Monday in September),
//   Thanksgiving (4th Thursday in November), Christmas Day.
// A fixed-date holiday on a Saturday closes the Friday before, and on a Sunday
// the Monday after. The exception is New Year's Day on a Saturday: the market
// stays open the Friday before (NYSE Rule 7.2).
//
// Early closes (the day after Thanksgiving, Christmas Eve) are trading days.
// Unscheduled closures (national days of mourning, emergencies) can't be
// predicted; on one, the check records a day like any other.

const iso = (y: number, m: number, d: number) =>
  `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

const weekday = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();

/** The nth (1-based) given weekday of a month; n = -1 for the last. */
function nthWeekday(y: number, m: number, dow: number, n: number): string {
  if (n > 0) {
    const first = weekday(y, m, 1);
    return iso(y, m, 1 + ((dow - first + 7) % 7) + (n - 1) * 7);
  }
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const last = weekday(y, m, lastDay);
  return iso(y, m, lastDay - ((last - dow + 7) % 7));
}

/** Easter Sunday (Gregorian), by the anonymous algorithm. */
function easter(y: number): { m: number; d: number } {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  return { m: month, d: ((h + l - 7 * m + 114) % 31) + 1 };
}

/** A fixed-date holiday moved off the weekend: Saturday → Friday, Sunday → Monday. */
function observed(y: number, m: number, d: number): string {
  const t = Date.UTC(y, m - 1, d);
  const dow = new Date(t).getUTCDay();
  const shifted = dow === 6 ? t - 86_400_000 : dow === 0 ? t + 86_400_000 : t;
  return new Date(shifted).toISOString().slice(0, 10);
}

const cache = new Map<number, ReadonlySet<string>>();

/** The weekday dates the market is closed in a year. */
export function marketHolidays(y: number): ReadonlySet<string> {
  const hit = cache.get(y);
  if (hit) return hit;
  const days = new Set<string>();
  // New Year's Day: Sunday → Monday; Saturday → not made up.
  if (weekday(y, 1, 1) !== 6) days.add(observed(y, 1, 1));
  days.add(nthWeekday(y, 1, 1, 3));    // Martin Luther King Jr. Day
  days.add(nthWeekday(y, 2, 1, 3));    // Washington's Birthday
  const e = easter(y);
  days.add(new Date(Date.UTC(y, e.m - 1, e.d) - 2 * 86_400_000).toISOString().slice(0, 10)); // Good Friday
  days.add(nthWeekday(y, 5, 1, -1));   // Memorial Day
  if (y >= 2022) days.add(observed(y, 6, 19)); // Juneteenth
  days.add(observed(y, 7, 4));         // Independence Day
  days.add(nthWeekday(y, 9, 1, 1));    // Labor Day
  days.add(nthWeekday(y, 11, 4, 4));   // Thanksgiving
  days.add(observed(y, 12, 25));       // Christmas
  cache.set(y, days);
  return days;
}

/** Whether `date` (YYYY-MM-DD) is a weekend day. */
export function isWeekend(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/** Whether the US stock market trades on `date` (YYYY-MM-DD, US Eastern calendar). */
export function isTradingDay(date: string): boolean {
  if (isWeekend(date)) return false;
  return !marketHolidays(Number(date.slice(0, 4))).has(date);
}
