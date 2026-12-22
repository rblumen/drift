// src/ui/alerts/historyGeometry.ts — the drift history chart's numbers (spec
// §5.14). Pure: no React. One small panel per asset class, all on the same
// vertical scale so a wide drift looks wide next to a narrow one.

import type { HistoryDay } from '../../sync/alertsApi';

export const PANEL_W = 320;
export const PANEL_H = 128;
/** Room on the left for the drift labels and below for the dates. */
export const PAD = { top: 10, right: 10, bottom: 20, left: 38 };

export interface SeriesPoint {
  date: string;
  /** Days since the first date in the chart. */
  t: number;
  drift: number;
  tolerance: number;
  out: boolean;
}

export interface ClassSeries {
  assetClass: string;
  points: SeriesPoint[];
}

const dayNumber = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);

/** One series per class that has a target or a holding on any day, in `order`. */
export function buildSeries(days: HistoryDay[], order: readonly string[]): ClassSeries[] {
  if (days.length === 0) return [];
  const first = dayNumber(days[0].date);
  const byClass = new Map<string, SeriesPoint[]>();
  for (const day of days) {
    for (const [assetClass, c] of Object.entries(day.classes)) {
      if (!Number.isFinite(c.drift) || !Number.isFinite(c.tolerance)) continue;
      const points = byClass.get(assetClass) ?? [];
      points.push({ date: day.date, t: dayNumber(day.date) - first, drift: c.drift, tolerance: c.tolerance, out: c.state !== 'in' });
      byClass.set(assetClass, points);
    }
  }
  const rank = (ac: string) => { const i = order.indexOf(ac); return i < 0 ? order.length : i; };
  return [...byClass.entries()]
    .filter(([, points]) => points.some(p => Math.abs(p.drift) > 1e-6 || p.tolerance > 0))
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([assetClass, points]) => ({ assetClass, points }));
}

/** The shared half-height of the vertical scale: the largest drift or band, plus
 *  headroom, rounded up to a whole percentage point. Never under 2pp. */
export function scaleMax(series: ClassSeries[]): number {
  let max = 0;
  for (const s of series) for (const p of s.points) max = Math.max(max, Math.abs(p.drift), p.tolerance);
  return Math.max(0.02, Math.ceil(max * 1.1 * 100) / 100);
}

export interface Scales {
  x: (t: number) => number;
  y: (drift: number) => number;
  span: number;
}

export function scales(days: HistoryDay[], max: number): Scales {
  const span = days.length < 2 ? 0 : dayNumber(days[days.length - 1].date) - dayNumber(days[0].date);
  const w = PANEL_W - PAD.left - PAD.right;
  const h = PANEL_H - PAD.top - PAD.bottom;
  return {
    span,
    // A single day sits in the middle.
    x: t => PAD.left + (span === 0 ? w / 2 : (t / span) * w),
    y: drift => PAD.top + h / 2 - (Math.max(-max, Math.min(max, drift)) / max) * (h / 2),
  };
}

const n = (v: number) => v.toFixed(1);

export function linePath(points: SeriesPoint[], s: Scales): string {
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${n(s.x(p.t))},${n(s.y(p.drift))}`).join('');
}

/** The band as a closed shape: it follows the tolerance when a strategy change moved it. */
export function bandPath(points: SeriesPoint[], s: Scales): string {
  if (points.length === 0) return '';
  if (points.length === 1) {
    const p = points[0];
    return `M${PAD.left},${n(s.y(p.tolerance))}H${PANEL_W - PAD.right}V${n(s.y(-p.tolerance))}H${PAD.left}Z`;
  }
  const top = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${n(s.x(p.t))},${n(s.y(p.tolerance))}`).join('');
  const bottom = [...points].reverse().map(p => `L${n(s.x(p.t))},${n(s.y(-p.tolerance))}`).join('');
  return `${top}${bottom}Z`;
}

/** Vertical axis labels: the top, zero and bottom of the shared scale. */
export function yTicks(max: number): { value: number; label: string }[] {
  const pp = Math.round(max * 100);
  return [{ value: max, label: `+${pp}pp` }, { value: 0, label: '0' }, { value: -max, label: `−${pp}pp` }];
}

/** Horizontal axis labels: the first and last day, and the middle one when the
 *  range is long enough for three to fit. `t` is days since the first date. */
export function xTicks(days: HistoryDay[]): { t: number; label: string; anchor: 'start' | 'middle' | 'end' }[] {
  if (days.length === 0) return [];
  const first = dayNumber(days[0].date);
  const at = (d: HistoryDay) => dayNumber(d.date) - first;
  const short = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const last = days[days.length - 1];
  if (days.length === 1) return [{ t: 0, label: short(last.date), anchor: 'middle' }];
  const ticks: { t: number; label: string; anchor: 'start' | 'middle' | 'end' }[] = [{ t: 0, label: short(days[0].date), anchor: 'start' }];
  if (days.length >= 5) {
    const mid = days[Math.floor((days.length - 1) / 2)];
    ticks.push({ t: at(mid), label: short(mid.date), anchor: 'middle' });
  }
  ticks.push({ t: at(last), label: short(last.date), anchor: 'end' });
  return ticks;
}

/** The index of the day nearest to a horizontal position (in panel units). */
export function nearestDay(days: HistoryDay[], s: Scales, px: number): number {
  if (days.length === 0) return -1;
  const first = dayNumber(days[0].date);
  let best = 0;
  let bestGap = Infinity;
  days.forEach((d, i) => {
    const gap = Math.abs(s.x(dayNumber(d.date) - first) - px);
    if (gap < bestGap) { best = i; bestGap = gap; }
  });
  return best;
}

/** Drift in percentage points, signed: "+1.2pp". */
export function fmtPp(drift: number): string {
  const pp = drift * 100;
  const shown = Math.abs(pp) < 0.05 ? 0 : pp;
  return `${shown > 0 ? '+' : shown < 0 ? '−' : ''}${Math.abs(shown).toFixed(1)}pp`;
}

/** "Dec 8, 2026" from `2026-12-08`, in UTC so the date never shifts. */
export function fmtDay(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
