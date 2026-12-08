// Day arithmetic and local-date strings shared by the reminder UI, the Results
// reminder banner, calendar links and the exported report (#343). Pure.

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Calendar days from `nowMs` to `targetMs` (local dates, time of day ignored);
 *  positive if the target is in the future. */
export function daysUntil(nowMs: number, targetMs: number): number {
  const now = new Date(nowMs);
  const target = new Date(targetMs);
  const a = Date.UTC(target.getFullYear(), target.getMonth(), target.getDate());
  const b = Date.UTC(now.getFullYear(),    now.getMonth(),    now.getDate());
  return Math.round((a - b) / MS_PER_DAY);
}

/** Whole 24-hour periods since `thenMs`, never negative. */
export function daysSince(nowMs: number, thenMs: number): number {
  return Math.max(0, Math.floor((nowMs - thenMs) / MS_PER_DAY));
}

/** Local date as `YYYY-MM-DD`. */
export function localIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
