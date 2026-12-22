// src/ui/alerts/HistoryCard.tsx — Results → History (spec §5.14). Signed-in
// mode only, and only where alerts are available. One small panel per asset
// class: its drift from target over time, with its band shaded. All panels
// share one vertical scale. Weights only: no dollar values are stored or shown.

import { useMemo, useRef, useState } from 'react';
import { ALL_ASSET_CLASSES } from '../../engine/types';
import type { Alert, HistoryDay } from '../../sync/alertsApi';
import { useHistory, type HistoryRange, type HistoryState } from '../../sync/useHistory';
import { Card } from '../card';
import { AC_COLOR, AC_LABEL } from '../fmt';
import { segmentedTrackStyle, segmentStyle } from '../segmented';
import {
  bandPath, buildSeries, fmtDay, fmtPp, linePath, nearestDay, scaleMax, scales, xTicks, yTicks,
  PAD, PANEL_H, PANEL_W, type ClassSeries, type Scales,
} from './historyGeometry';

const RANGES: { id: HistoryRange; label: string }[] = [
  { id: '30d', label: '30 days' }, { id: '90d', label: '90 days' }, { id: '1y', label: '1 year' }, { id: 'all', label: 'All' },
];

const LINE = '#0d3e7a';   // brand-600
const BAND = '#e8f0f9';   // brand-50
const OUT = '#c2410c';    // outside the band
const AXIS = '#c9d0da';
const TICK = '#8792a0';
const MONO = 'ui-monospace, monospace';
const label = (ac: string) => AC_LABEL[ac] ?? ac;

function Panel({
  series, s, max, days, hover, setHover, opened,
}: {
  series: ClassSeries; s: Scales; max: number; days: HistoryDay[];
  hover: number | null; setHover: (i: number | null) => void;
  /** Dates an alert opened for this class. */
  opened: Set<string>;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const last = series.points[series.points.length - 1];
  const hoverDate = hover === null ? null : days[hover]?.date ?? null;
  const shown = (hoverDate && series.points.find(p => p.date === hoverDate)) || (hoverDate ? null : last);
  const move = (clientX: number) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box || box.width === 0) return;
    setHover(nearestDay(days, s, ((clientX - box.left) / box.width) * PANEL_W));
  };
  // Many days: smaller marks, so a long run outside the band doesn't bury the line.
  const dense = series.points.length > 40;
  const hoverPoint = hoverDate ? series.points.find(p => p.date === hoverDate) : undefined;
  return (
    <div className="min-w-0" data-history-class={series.assetClass}>
      <div className="flex items-baseline justify-between gap-2 mb-1">
        <span className="flex items-center gap-1.5 min-w-0 text-[12px] text-ink">
          <span className="w-2 h-2 rounded-sm shrink-0" style={{ backgroundColor: AC_COLOR[series.assetClass] ?? '#8a8175' }} />
          <span className="truncate">{label(series.assetClass)}</span>
        </span>
        <span className="font-mono text-[11px] text-muted-1 shrink-0 tabular-nums">
          {shown ? `${fmtPp(shown.drift)}${shown.out ? ' · outside band' : ''}` : 'no data'}
        </span>
      </div>
      <svg
        ref={ref}
        viewBox={`0 0 ${PANEL_W} ${PANEL_H}`}
        className="w-full h-auto block touch-pan-y select-none"
        role="img"
        aria-label={`${label(series.assetClass)}: drift from target, ${series.points.length} days. Latest ${fmtPp(last.drift)}, band ±${(last.tolerance * 100).toFixed(1)}pp.`}
        onPointerMove={e => move(e.clientX)}
        onPointerDown={e => move(e.clientX)}
        onPointerLeave={() => setHover(null)}
      >
        <rect x={0} y={0} width={PANEL_W} height={PANEL_H} rx={6} fill="#fff" stroke="#e5e8ee" />
        <path d={bandPath(series.points, s)} fill={BAND} />
        <line x1={PAD.left} x2={PANEL_W - PAD.right} y1={s.y(0)} y2={s.y(0)} stroke={AXIS} strokeWidth={1} />
        <g aria-hidden="true" fontSize={9} fill={TICK} fontFamily={MONO}>
          {yTicks(max).map(t => (
            <text key={t.label} data-y-tick x={PAD.left - 5} y={s.y(t.value)} textAnchor="end" dominantBaseline="middle">{t.label}</text>
          ))}
          {xTicks(days).map(t => (
            <text key={t.label} data-x-tick x={s.x(t.t)} y={PANEL_H - 6} textAnchor={t.anchor}>{t.label}</text>
          ))}
        </g>
        {series.points.length > 1
          ? <path d={linePath(series.points, s)} fill="none" stroke={LINE} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          : <circle cx={s.x(last.t)} cy={s.y(last.drift)} r={4} fill={LINE} stroke="#fff" strokeWidth={2} />}
        {series.points.filter(p => p.out).map(p => (
          <circle key={p.date} cx={s.x(p.t)} cy={s.y(p.drift)} r={dense ? 2 : 3} fill={OUT} stroke={dense ? 'none' : '#fff'} strokeWidth={1.5} />
        ))}
        {series.points.filter(p => opened.has(p.date)).map(p => (
          <path key={p.date} data-alert-opened={p.date} transform={`translate(${s.x(p.t)},${PAD.top - 6})`} d="M-4,0H4L0,6Z" fill={OUT} />
        ))}
        {hoverPoint && (
          <g pointerEvents="none">
            <line x1={s.x(hoverPoint.t)} x2={s.x(hoverPoint.t)} y1={PAD.top} y2={PANEL_H - PAD.bottom} stroke="#6b7685" strokeWidth={1} />
            <circle cx={s.x(hoverPoint.t)} cy={s.y(hoverPoint.drift)} r={4} fill={hoverPoint.out ? OUT : LINE} stroke="#fff" strokeWidth={2} />
          </g>
        )}
      </svg>
    </div>
  );
}

function HistoryTable({ days, series }: { days: HistoryDay[]; series: ClassSeries[] }) {
  const rows = [...days].reverse();
  return (
    <div className="overflow-auto max-h-[420px] border border-line rounded-lg">
      <table className="w-full text-[12px] border-collapse">
        <thead className="sticky top-0 bg-tint">
          <tr>
            <th className="text-left font-medium text-muted-1 px-3 py-2 whitespace-nowrap">Day</th>
            {series.map(s => (
              <th key={s.assetClass} className="text-right font-medium text-muted-1 px-3 py-2 whitespace-nowrap">{label(s.assetClass)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(d => (
            <tr key={d.date} className="border-t border-line">
              <td className="px-3 py-1.5 whitespace-nowrap text-ink">{fmtDay(d.date)}</td>
              {series.map(s => {
                const c = d.classes[s.assetClass];
                return (
                  <td key={s.assetClass} className="px-3 py-1.5 text-right font-mono tabular-nums whitespace-nowrap text-ink">
                    {c ? `${fmtPp(c.drift)}${c.state !== 'in' ? ' *' : ''}` : '–'}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function HistoryCard({ portfolioId, alert }: { portfolioId: string; alert: Alert | null }) {
  const [range, setRange] = useState<HistoryRange>('90d');
  const { status, days } = useHistory(portfolioId, range, true);
  return <HistoryView status={status} days={days} range={range} setRange={setRange} alert={alert} />;
}

/** The card itself, given its data. */
export function HistoryView({ status, days, range, setRange, alert }: {
  status: HistoryState['status']; days: HistoryDay[]; range: HistoryRange; setRange: (r: HistoryRange) => void; alert: Alert | null;
}) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const [hover, setHover] = useState<number | null>(null);

  const series = useMemo(() => buildSeries(days, ALL_ASSET_CLASSES), [days]);
  const max = useMemo(() => scaleMax(series), [series]);
  const s = useMemo(() => scales(days, max), [days, max]);
  const opened = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const e of alert?.episodes ?? []) {
      if (!e.emailed) continue;
      map.set(e.assetClass, (map.get(e.assetClass) ?? new Set()).add(e.since));
    }
    return map;
  }, [alert]);
  const none = useMemo(() => new Set<string>(), []);
  const hoverDate = hover === null ? null : days[hover]?.date ?? null;

  const pick = (active: boolean) => ({ ...segmentStyle(active), lineHeight: 1.2, padding: '6px 11px', fontSize: 12, fontWeight: 500 });

  return (
    <Card title="Drift history" meta={days.length > 0 ? `${days.length} ${days.length === 1 ? 'day' : 'days'}` : undefined}>
      <div className="p-4 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div style={segmentedTrackStyle} role="group" aria-label="History range">
            {RANGES.map(r => (
              <button key={r.id} type="button" aria-pressed={range === r.id} style={pick(range === r.id)}
                onClick={() => { setRange(r.id); setHover(null); }}>{r.label}</button>
            ))}
          </div>
          <div style={segmentedTrackStyle} role="group" aria-label="History view">
            {(['chart', 'table'] as const).map(v => (
              <button key={v} type="button" aria-pressed={view === v} style={pick(view === v)} onClick={() => setView(v)}>
                {v === 'chart' ? 'Chart' : 'Table'}
              </button>
            ))}
          </div>
        </div>

        {status === 'error' && <p className="text-[13px] text-muted-1">History couldn't be loaded. Try again in a minute.</p>}
        {status === 'loading' && days.length === 0 && <p className="text-[13px] text-muted-1">Loading history…</p>}
        {status === 'ready' && series.length === 0 && (
          <p className="text-[13px] text-muted-1">
            No history in this range yet. Drift records one point each trading day, after the market closes.
          </p>
        )}

        {series.length > 0 && view === 'chart' && (
          <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-1">
              <span className="flex items-center gap-1.5"><span className="inline-block w-4 h-0.5 rounded" style={{ background: LINE }} />Drift from target</span>
              <span className="flex items-center gap-1.5"><span className="inline-block w-4 h-2.5 rounded-sm" style={{ background: BAND }} />Tolerance band</span>
              <span className="flex items-center gap-1.5"><span className="inline-block w-2 h-2 rounded-full" style={{ background: OUT }} />Outside band</span>
              {opened.size > 0 && (
                <span className="flex items-center gap-1.5">
                  <svg width="9" height="7" viewBox="-4 0 8 6" aria-hidden="true"><path d="M-4,0H4L0,6Z" fill={OUT} /></svg>Alert emailed for a drift that began here
                </span>
              )}
              <span className="ml-auto font-mono tabular-nums text-ink" aria-live="polite">
                {hoverDate ? fmtDay(hoverDate) : `Latest: ${fmtDay(days[days.length - 1].date)}`}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-x-4 gap-y-4">
              {series.map(one => (
                <Panel key={one.assetClass} series={one} s={s} max={max} days={days} hover={hover} setHover={setHover}
                  opened={opened.get(one.assetClass) ?? none} />
              ))}
            </div>
            <p className="text-[11px] text-muted-2">
              Percentage points above or below target, all panels on the same scale (±{(max * 100).toFixed(0)}pp).
              One point per trading day; market holidays and days the sync failed are left out.
            </p>
          </>
        )}
        {series.length > 0 && view === 'table' && (
          <>
            <HistoryTable days={days} series={series} />
            <p className="text-[11px] text-muted-2">Drift from target in percentage points. * outside the band that day.</p>
          </>
        )}
      </div>
    </Card>
  );
}
