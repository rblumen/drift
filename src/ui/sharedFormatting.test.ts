// #343: hand-rolled number formatting, drift labels, chart geometry and day
// arithmetic were routed through shared helpers. Each table below runs the
// helper against the expression it replaced (copied verbatim as the oracle),
// so the displayed output is provably unchanged.
import { describe, it, expect } from 'vitest';
import { fmtDriftPp, fmtPct, fmtPctValue, fmtPrice } from './fmt';
import { annularPath, slicePath } from './chartGeometry';
import { daysSince, daysUntil, localIsoDate } from './dates';

const FRACTIONS = [0, 0.0004, 0.001, 0.0015, 0.0049, 0.005, 0.0123, 0.125, 0.15, 0.285, 1 / 3, 0.4995, 0.5, 0.999, 1];

describe('percent formatting (PieChart, StackedBars, exportReport, OverviewPanel, ClassifyPanel)', () => {
  // ((value / total) * 100).toFixed(d) + '%'  →  fmtPct(value / total, d)
  it.each([
    [1, 3], [2, 3], [0, 5], [5, 5], [123.45, 1000], [15, 100], [28.5, 100], [999.5, 100_000], [7, 7_000_001],
  ])('value %s of total %s matches the old expression', (value, total) => {
    for (const d of [0, 1]) {
      expect(fmtPct(value / total, d)).toBe(`${((value / total) * 100).toFixed(d)}%`);
    }
  });

  // `${(x * 100).toFixed(1)}%` (OverviewPanel max drift)  →  fmtPct(x)
  it.each(FRACTIONS)('fraction %s matches (x * 100).toFixed(1)%', x => {
    expect(fmtPct(x)).toBe(`${(x * 100).toFixed(1)}%`);
  });

  // `${Math.round(x * 100)}%` (ClassifyPanel family bar, blended-fund breakdown)
  // →  fmtPct(x, 0). Equal for the non-negative shares these show.
  it.each(FRACTIONS)('non-negative share %s matches Math.round(x * 100)%', x => {
    expect(fmtPct(x, 0)).toBe(`${Math.round(x * 100)}%`);
  });

  // `{pct.toFixed(1)}%` on a value already in percent (PositionsPanel group
  // share, ClassifyPanel/StrategyPanel sums)  →  fmtPctValue(pct)
  it.each([0, 0.05, 0.15, 12.25, 33.333, 99.95, 100, 100.04])('percent value %s', pct => {
    expect(fmtPctValue(pct)).toBe(`${pct.toFixed(1)}%`);
  });
});

describe('fmtPrice (PositionsPanel price and cost-basis cells)', () => {
  it.each([0.01, 1, 9.999, 12.345, 100, 1234.5, 543210.987])('%s matches `$${n.toFixed(2)}`', n => {
    expect(fmtPrice(n)).toBe(`$${n.toFixed(2)}`);
  });
  it('keeps the ungrouped form (no thousands separator)', () => {
    expect(fmtPrice(1234.5)).toBe('$1234.50');
  });
});

describe('fmtDriftPp (four drift labels)', () => {
  // Zero and values that round to 0.0 are covered in fmt.rounding.test.ts: they
  // show "0.0" with no arrow or sign.
  const DRIFTS = [-0.25, -0.0123, -0.0021, -0.0006, 0.0006, 0.0021, 0.0123, 0.25];

  // AllocationViews: neutral = |d| < 0.001, always a space after the arrow slot.
  it.each(DRIFTS)('AllocationViews table, drift %s', drift => {
    const neutral = Math.abs(drift) < 0.001;
    const arrow = neutral ? '' : drift > 0 ? '▲' : '▼';
    const sign = drift >= 0 ? '+' : '−';
    expect(fmtDriftPp(drift, neutral, 'always')).toBe(`${arrow} ${sign}${Math.abs(drift * 100).toFixed(1)}`);
  });

  // BulletBars: neutral = |d| <= 0.002, no space.
  it.each(DRIFTS)('BulletBars, drift %s', drift => {
    const neutral = Math.abs(drift) <= 0.002;
    const over = drift >= 0;
    const arrow = neutral ? '' : over ? '▲' : '▼';
    const sign = over ? '+' : '−';
    expect(fmtDriftPp(drift, neutral, 'none')).toBe(`${arrow}${sign}${Math.abs(drift * 100).toFixed(1)}`);
  });

  // RadarChart: arrow carries its own trailing space.
  it.each(DRIFTS)('RadarChart, drift %s', drift => {
    const neutral = Math.abs(drift) <= 0.002;
    const over = drift >= 0;
    const arrow = neutral ? '' : over ? '▲ ' : '▼ ';
    const sign = over ? '+' : '−';
    expect(fmtDriftPp(drift, neutral, 'arrow')).toBe(`${arrow}${sign}${Math.abs(drift * 100).toFixed(1)}`);
  });

  // OverviewPanel: delta already in pp, rounded to 0.1 first; the 0.0 case is
  // handled by the caller.
  it.each([-12.34, -1.25, -0.06, 0.06, 0.15, 0.3, 1.25, 2.05, 12.34])('OverviewPanel, %s pp', pp => {
    const rounded = Math.round(pp * 10) / 10;
    const over = rounded > 0;
    expect(fmtDriftPp(rounded / 100, false, 'arrow')).toBe(`${over ? '▲ +' : '▼ −'}${Math.abs(rounded).toFixed(1)}`);
  });
});

describe('chart geometry (PieChart, WeightPie, exportReport)', () => {
  // Oracles: the three removed implementations.
  function polarXY(cx: number, cy: number, r: number, deg: number) {
    const rad = (deg - 90) * (Math.PI / 180);
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  }
  function pieChartPath(cx: number, cy: number, r: number, start: number, end: number): string {
    if (end - start >= 359.999) return `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.001} ${cy - r} Z`;
    const s = polarXY(cx, cy, r, start);
    const e = polarXY(cx, cy, r, end);
    const large = end - start > 180 ? 1 : 0;
    return `M ${cx} ${cy} L ${s.x} ${s.y} A ${r} ${r} 0 ${large} 1 ${e.x} ${e.y} Z`;
  }
  function reportPath(cx: number, cy: number, r: number, start: number, end: number): string {
    if (end - start >= 359.999) return `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${(cx - 0.001).toFixed(3)} ${cy - r} Z`;
    const s = polarXY(cx, cy, r, start);
    const e = polarXY(cx, cy, r, end);
    const large = end - start > 180 ? 1 : 0;
    return `M ${cx} ${cy} L ${s.x.toFixed(2)} ${s.y.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${e.x.toFixed(2)} ${e.y.toFixed(2)} Z`;
  }
  function weightPiePath(cx: number, cy: number, r: number, start: number, end: number): string {
    if (end - start >= 2 * Math.PI - 0.001) return `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.001} ${cy - r} Z`;
    const p = (a: number) => ({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
    const s = p(start), e = p(end);
    const large = end - start > Math.PI ? 1 : 0;
    return `M ${cx} ${cy} L ${s.x.toFixed(2)} ${s.y.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${e.x.toFixed(2)} ${e.y.toFixed(2)} Z`;
  }

  const SPANS: [number, number][] = [[0, 10], [0, 90], [45, 200], [120, 359], [300, 360], [0, 180], [0, 360], [10, 370]];

  it.each(SPANS)('PieChart full precision, %s° → %s°', (a, b) => {
    expect(slicePath(56, 56, 50, a, b)).toBe(pieChartPath(56, 56, 50, a, b));
  });

  it.each(SPANS)('report pie (2 decimals), %s° → %s°', (a, b) => {
    expect(slicePath(44, 44, 40, a, b, 2)).toBe(reportPath(44, 44, 40, a, b));
  });

  // WeightPie walked radians from -π/2; it now walks degrees from 0. Slices are
  // cumulative weights, as in the component.
  it.each([
    [[1]], [[0.6, 0.4]], [[0.25, 0.25, 0.25, 0.25]], [[0.1, 0.2, 0.3, 0.15, 0.25]], [[0.55, 0.3, 0.15]],
  ])('WeightPie slices %j', weights => {
    let rad = -Math.PI / 2, deg = 0;
    for (const w of weights) {
      const nextRad = rad + w * 2 * Math.PI, nextDeg = deg + w * 360;
      expect(slicePath(90, 90, 83, deg, nextDeg, 2)).toBe(weightPiePath(90, 90, 83, rad, nextRad));
      rad = nextRad; deg = nextDeg;
    }
  });

  it('donut ring segment matches the report formula', () => {
    const oR = 66, iR = 45, cx = 70, cy = 70;
    const pt = (d: number, r: number) => polarXY(cx, cy, r, d);
    const f = (n: number) => n.toFixed(2);
    const [s, e] = [30, 250];
    const oS = pt(s, oR), oE = pt(e, oR), iS = pt(s, iR), iE = pt(e, iR);
    expect(annularPath(cx, cy, oR, iR, s, e)).toBe(
      `M${f(oS.x)} ${f(oS.y)} A${oR} ${oR} 0 1 1 ${f(oE.x)} ${f(oE.y)} L${f(iE.x)} ${f(iE.y)} A${iR} ${iR} 0 1 0 ${f(iS.x)} ${f(iS.y)} Z`,
    );
    expect(annularPath(cx, cy, oR, iR, 0, 360)).toMatch(/^M70 4 A66 66 0 1 1 70 136 /);
  });
});

describe('dates', () => {
  it('daysUntil counts calendar days, ignoring the time of day', () => {
    const now = new Date(2027, 0, 15, 23, 30).getTime();
    expect(daysUntil(now, new Date(2027, 0, 16, 0, 5).getTime())).toBe(1);
    expect(daysUntil(now, new Date(2027, 0, 15, 1).getTime())).toBe(0);
    expect(daysUntil(now, new Date(2027, 0, 8).getTime())).toBe(-7);
  });

  it.each([
    [0, 0], [1, 0], [86_399_999, 0], [86_400_000, 1], [10.5 * 86_400_000, 10], [-5 * 86_400_000, 0],
  ])('daysSince after %s ms is %s (old floor formula)', (elapsed, days) => {
    const now = 1_800_000_000_000;
    expect(daysSince(now, now - elapsed)).toBe(days);
    expect(daysSince(now, now - elapsed)).toBe(Math.max(0, Math.floor((now - (now - elapsed)) / (24 * 60 * 60 * 1000))));
  });

  it('localIsoDate pads month and day', () => {
    expect(localIsoDate(new Date(2027, 2, 5))).toBe('2027-03-05');
    expect(localIsoDate(new Date(2027, 11, 31, 23, 59))).toBe('2027-12-31');
  });
});
