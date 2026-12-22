import { describe, expect, it } from 'vitest';
import type { HistoryDay } from '../../sync/alertsApi';
import { bandPath, buildSeries, fmtDay, fmtPp, linePath, nearestDay, PAD, PANEL_H, PANEL_W, scaleMax, scales, xTicks, yTicks } from './historyGeometry';

const cls = (drift: number, tolerance = 0.05) => ({
  weight: 0.5 + drift, target: 0.5, tolerance, drift, state: drift > tolerance ? 'over' as const : drift < -tolerance ? 'under' as const : 'in' as const,
});
const days: HistoryDay[] = [
  { date: '2026-12-04', inBand: true, classes: { US_LARGE_CAP: cls(0.01), FIXED_INCOME: cls(-0.01, 0.03), CASH: { weight: 0, target: 0, tolerance: 0, drift: 0, state: 'in' } } },
  { date: '2026-12-07', inBand: false, classes: { US_LARGE_CAP: cls(0.08), FIXED_INCOME: cls(-0.04, 0.03) } },
  { date: '2026-12-08', inBand: true, classes: { US_LARGE_CAP: cls(0.02), FIXED_INCOME: cls(0, 0.03) } },
];
const ORDER = ['US_LARGE_CAP', 'FIXED_INCOME', 'CASH'];

describe('history chart geometry', () => {
  it('builds one series per class with a target or holding, in the given order, spaced by date', () => {
    const series = buildSeries(days, ['FIXED_INCOME', 'US_LARGE_CAP', 'CASH']);
    expect(series.map(s => s.assetClass)).toEqual(['FIXED_INCOME', 'US_LARGE_CAP']); // CASH: never held or targeted
    expect(series[1].points.map(p => p.t)).toEqual([0, 3, 4]); // the weekend is a gap, not a point
    expect(series[1].points.map(p => p.out)).toEqual([false, true, false]);
    expect(buildSeries([], ORDER)).toEqual([]);
  });

  it('shares one scale that covers every drift and band, with headroom', () => {
    const max = scaleMax(buildSeries(days, ORDER));
    expect(max).toBeCloseTo(0.09);
    expect(scaleMax([])).toBe(0.02);
    const s = scales(days, max);
    expect(s.y(0)).toBeCloseTo(PAD.top + (PANEL_H - PAD.top - PAD.bottom) / 2);
    expect(s.y(max)).toBeCloseTo(PAD.top);
    expect(s.y(99)).toBeCloseTo(PAD.top); // clamped, never off the panel
    expect(s.x(0)).toBe(PAD.left);
    expect(s.x(4)).toBe(PANEL_W - PAD.right);
  });

  it('draws a line through every point and a closed band', () => {
    const [us] = buildSeries(days, ORDER);
    const s = scales(days, 0.09);
    expect(linePath(us.points, s).match(/[ML]/g)).toHaveLength(3);
    expect(bandPath(us.points, s)).toMatch(/^M.*Z$/);
    expect(bandPath([], s)).toBe('');
  });

  it('a single day sits mid-panel with a full-width band', () => {
    const one = [days[0]];
    const s = scales(one, 0.05);
    expect(s.x(0)).toBe(PAD.left + (PANEL_W - PAD.left - PAD.right) / 2); // middle of the plot area
    expect(bandPath(buildSeries(one, ORDER)[0].points, s)).toContain(`H${PANEL_W - PAD.right}`);
    expect(nearestDay(one, s, 5)).toBe(0);
  });

  it('finds the day nearest the pointer', () => {
    const s = scales(days, 0.09);
    expect(nearestDay(days, s, 0)).toBe(0);
    expect(nearestDay(days, s, PANEL_W)).toBe(2);
    expect(nearestDay(days, s, s.x(3) - 3)).toBe(1);
    expect(nearestDay([], s, 10)).toBe(-1);
  });

  it('formats drift and dates', () => {
    expect(fmtPp(0.0123)).toBe('+1.2pp');
    expect(fmtPp(-0.05)).toBe('−5.0pp');
    expect(fmtPp(0.0001)).toBe('0.0pp');
    expect(fmtDay('2026-12-08')).toBe('Dec 8, 2026');
  });

  it('labels the vertical axis at the top, zero and bottom of the shared scale', () => {
    expect(yTicks(0.04)).toEqual([{ value: 0.04, label: '+4pp' }, { value: 0, label: '0' }, { value: -0.04, label: '−4pp' }]);
  });

  it('labels the horizontal axis with the first and last day, and the middle one when there is room', () => {
    expect(xTicks([])).toEqual([]);
    expect(xTicks(days.slice(0, 1))).toEqual([{ t: 0, label: 'Dec 4', anchor: 'middle' }]);
    expect(xTicks(days)).toEqual([{ t: 0, label: 'Dec 4', anchor: 'start' }, { t: 4, label: 'Dec 8', anchor: 'end' }]);
    const five = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07'].map(date => ({ ...days[0], date }));
    expect(xTicks(five).map(t => t.label)).toEqual(['Dec 1', 'Dec 3', 'Dec 7']);
  });

  it('leaves room for the labels inside the panel', () => {
    const s = scales(days, 0.04);
    expect(s.x(0)).toBe(PAD.left);
    expect(PAD.left).toBeGreaterThanOrEqual(30);
    expect(s.y(-0.04)).toBe(PANEL_H - PAD.bottom);
    expect(PAD.bottom).toBeGreaterThanOrEqual(16);
  });
});
