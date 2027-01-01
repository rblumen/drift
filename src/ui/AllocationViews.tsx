// src/ui/AllocationViews.tsx — the household-allocation card body (issue #98).
//
// A segmented icon toggle (donut / radar / bar / mosaic) drives a chart pane and a
// companion drift table that is color-keyed to the plots. Radar and donut work
// at the family level (US / Intl / EM / Bonds / Alts, + Cash when material); the
// bar view drops to the active sub-classes. Ports section `2a` of the owner's
// design handoff. The mosaic view (#277) is per account, so it takes the whole
// pane and has no drift table.

import { DonutRings } from './DonutChart';
import type { DonutSlice } from './DonutChart';
import { RadarChart } from './RadarChart';
import type { RadarDatum } from './RadarChart';
import { BulletBars } from './BulletBars';
import type { BulletDatum } from './BulletBars';
import { fmtDriftPp, fmtPct, fmtUsdCompact } from './fmt';
import { segmentedTrackStyle, segmentStyle } from './segmented';
import { MosaicChart } from './MosaicChart';
import type { MosaicRow } from './MosaicChart';

export type ChartView = 'donut' | 'radar' | 'bar' | 'mosaic';
// The views the toggle offers. Radar is switched off for now, not removed: its
// component, caption and tests stay, and adding 'radar' back here restores it.
export const CHART_VIEWS: readonly ChartView[] = ['donut', 'bar', 'mosaic'];
export const DEFAULT_CHART_VIEW: ChartView = 'bar';

const OVER = '#e8600a';
const UNDER = '#1a5fa0';
const NEUTRAL = '#9ca3af';
const CURRENT = '#0d3e7a';
const TARGET = '#8792a0';

// Chart-pane min-height = the tallest of the three views after the #98 review
// tightening pass: bar 264 > donut 232 > radar ~225 (270px radar, vertically
// cropped; ~244 with a sixth Cash spoke). Keeps toggling reflow-free without
// reserving the old 300px of air.
const PANE_MIN_HEIGHT = 264;

interface Props {
  view: ChartView;
  /** Family rows in spoke order (US → … → Cash), for radar + donut + their table. */
  familyRows: RadarDatum[];
  /** Sub-class rows for the bar view + its table. */
  subRows: BulletDatum[];
  /** Family donut ramp — same order/keys as familyRows. */
  familyColors: string[];
  /**
   * Household total consistent with familyRows/subRows (issue #216) — the
   * same tax-adjusted `vizTotal` ResultsPanel already computes for these
   * weights. Drives the compact dollar amounts in the drift table and the
   * donut/bar/radar tooltips.
   */
  total: number;
  /** Account rows for the mosaic view (#277), current and after trades. */
  mosaicRows?: MosaicRow[];
}

// ── Segmented icon toggle ─────────────────────────────────────────────────────

const TAB_ORDER: readonly ChartView[] = CHART_VIEWS;
const TAB_LABEL: Record<ChartView, string> = {
  donut: 'Donut view',
  radar: 'Radar view',
  bar: 'Bar view',
  mosaic: 'By account view',
};
const TAB_TITLE: Record<ChartView, string> = { donut: 'Donut', radar: 'Radar', bar: 'Bar', mosaic: 'By account' };

function TabIcon({ view }: { view: ChartView }) {
  if (view === 'donut') {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="5.25" stroke="currentColor" strokeWidth="3" />
      </svg>
    );
  }
  if (view === 'radar') {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <polygon points="8,1.5 14.2,6 11.8,13.3 4.2,13.3 1.8,6" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        <line x1="8" y1="8" x2="8" y2="1.5" stroke="currentColor" strokeWidth="1" />
        <line x1="8" y1="8" x2="14.2" y2="6" stroke="currentColor" strokeWidth="1" />
        <line x1="8" y1="8" x2="11.8" y2="13.3" stroke="currentColor" strokeWidth="1" />
        <line x1="8" y1="8" x2="4.2" y2="13.3" stroke="currentColor" strokeWidth="1" />
        <line x1="8" y1="8" x2="1.8" y2="6" stroke="currentColor" strokeWidth="1" />
      </svg>
    );
  }
  if (view === 'mosaic') {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="7" height="6" rx="0.75" fill="currentColor" />
        <rect x="10" y="2" width="4" height="6" rx="0.75" fill="currentColor" />
        <rect x="2" y="9" width="3" height="2.25" rx="0.75" fill="currentColor" />
        <rect x="6" y="9" width="8" height="2.25" rx="0.75" fill="currentColor" />
        <rect x="2" y="12.25" width="9" height="1.75" rx="0.75" fill="currentColor" />
        <rect x="12" y="12.25" width="2" height="1.75" rx="0.75" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="6.5" width="3" height="7.5" rx="0.75" fill="currentColor" />
      <rect x="6.5" y="2" width="3" height="12" rx="0.75" fill="currentColor" />
      <rect x="11" y="9" width="3" height="5" rx="0.75" fill="currentColor" />
    </svg>
  );
}

// Exported so ResultsPanel can host the toggle in the collapsible card's tinted
// header (#194 stage 4 revision) while this module stays the source of truth
// for its markup/behaviour.
export function ChartToggle({ view, onViewChange }: { view: ChartView; onViewChange: (v: ChartView) => void }) {
  // Arrow-key roving focus across the tabs (nice-to-have per handoff).
  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const idx = TAB_ORDER.indexOf(view);
    const next = e.key === 'ArrowRight'
      ? TAB_ORDER[(idx + 1) % TAB_ORDER.length]
      : TAB_ORDER[(idx - 1 + TAB_ORDER.length) % TAB_ORDER.length];
    onViewChange(next);
    e.preventDefault();
  }
  return (
    <div
      role="group"
      aria-label="Allocation chart view"
      onKeyDown={onKeyDown}
      style={segmentedTrackStyle}
    >
      {TAB_ORDER.map(v => {
        const active = view === v;
        return (
          <button
            key={v}
            type="button"
            aria-label={TAB_LABEL[v]}
            aria-pressed={active}
            title={TAB_TITLE[v]}
            tabIndex={active ? 0 : -1}
            onClick={() => onViewChange(v)}
            style={segmentStyle(active)}
            className="tap"
          >
            <TabIcon view={v} />
          </button>
        );
      })}
    </div>
  );
}

// ── Drift table (color-keyed to the plots) ────────────────────────────────────

interface DriftRow {
  label: string;
  cur: number;
  tgt: number;
  /**
   * Row color key (donut view only): the family's donut-ramp color, shown as a
   * small filled square before the name. The donut encodes families purely by
   * color, so its table rows need the key; radar/bar encodings don't.
   */
  swatch?: string;
}

function driftMarks(cur: number, tgt: number) {
  const drift = cur - tgt;
  const neutral = Math.abs(drift) < 0.001;
  const color = neutral ? NEUTRAL : drift > 0 ? OVER : UNDER;
  return { text: fmtDriftPp(drift, neutral, 'always'), color };
}

function DriftTable({ firstCol, rows, total }: { firstCol: string; rows: DriftRow[]; total: number }) {
  const cols = '1fr 4.2rem 4.2rem 4rem';
  return (
    <div>
      <div
        className="grid items-center pb-1.5 border-b"
        style={{ gridTemplateColumns: cols, fontSize: '10.5px', color: '#9ca3af', borderColor: '#f1f3f6' }}
      >
        <span>{firstCol}</span>
        <span className="flex items-center justify-end gap-1.5">
          <span className="shrink-0" style={{ width: 9, height: 9, borderRadius: 2, background: CURRENT }} />
          Current
        </span>
        <span className="flex items-center justify-end gap-1.5">
          <span className="shrink-0" style={{ width: 11, height: 0, borderTop: `2px dashed ${TARGET}` }} />
          Target
        </span>
        <span className="text-right">Drift</span>
      </div>
      {rows.map(r => {
        const d = driftMarks(r.cur, r.tgt);
        return (
          <div
            key={r.label}
            className="grid items-center border-b"
            style={{ gridTemplateColumns: cols, fontSize: '12.5px', padding: '5px 0', borderColor: '#f7f8fa' }}
          >
            <span className="flex items-center gap-1.5 min-w-0" style={{ color: '#4b5563', fontWeight: 500 }}>
              {r.swatch && (
                <span
                  data-testid="drift-row-swatch"
                  className="shrink-0"
                  style={{ width: 9, height: 9, borderRadius: 2, background: r.swatch }}
                />
              )}
              <span className="truncate">{r.label}</span>
            </span>
            {/* Percent leads, compact dollar stacked below in muted small text
                (issue #216) — the 4.2rem column is too narrow for "% ($)" on
                one line without overflow, so the amount wraps to its own row
                instead of widening the column. */}
            <span className="text-right tabular-nums font-mono" style={{ color: CURRENT, fontSize: 12 }}>
              <div>{fmtPct(r.cur)}</div>
              <div style={{ fontSize: 9.5, color: '#a9c2dd' }}>({fmtUsdCompact(r.cur * total)})</div>
            </span>
            <span className="text-right tabular-nums font-mono" style={{ color: TARGET, fontSize: 12 }}>
              <div>{fmtPct(r.tgt)}</div>
              <div style={{ fontSize: 9.5, color: '#b7bfc9' }}>({fmtUsdCompact(r.tgt * total)})</div>
            </span>
            <span className="text-right tabular-nums font-mono" style={{ color: d.color, fontSize: 12 }}>{d.text}</span>
          </div>
        );
      })}
    </div>
  );
}

// ── View captions (copied from the design file's three variants) ──────────────

function Caption({ view }: { view: ChartView }) {
  return (
    <div className="mt-3" style={{ fontSize: '11.5px', color: '#8a94a1', lineHeight: 1.5 }}>
      {view === 'donut' && (
        <span>Inner ring = current · outer ring = target. The table columns above key to the bar view.</span>
      )}
      {view === 'radar' && (
        <span>
          <strong style={{ color: CURRENT }}>Current</strong> is the shaded shape ·{' '}
          <strong style={{ color: TARGET }}>target</strong> the dashed outline · the{' '}
          <strong style={{ color: OVER }}>orange</strong>/<strong style={{ color: UNDER }}>blue</strong> spoke
          segment is the drift — same colors as the Drift column.
        </span>
      )}
      {view === 'bar' && (
        <span>
          <strong style={{ color: CURRENT }}>Current</strong> is the solid bar · the{' '}
          <strong style={{ color: '#2a3441' }}>bold tick</strong> is the target · an{' '}
          <strong style={{ color: OVER }}>orange cap</strong> is excess above target, a{' '}
          <strong style={{ color: UNDER }}>dashed box</strong> is the shortfall to fill. Full sub-class
          breakdown — more classes than a radar can comfortably hold.
        </span>
      )}
    </div>
  );
}

// ── Card body ─────────────────────────────────────────────────────────────────

// The view toggle (ChartToggle) is hosted by the caller — ResultsPanel puts it in
// its collapsible card header (#194 stage 4 revision).
export function AllocationViews({ view, familyRows, subRows, familyColors, total, mosaicRows }: Props) {
  const isBar = view === 'bar';

  if (view === 'mosaic') {
    return (
      <div className="flex justify-center" style={{ minHeight: PANE_MIN_HEIGHT }}>
        {mosaicRows && mosaicRows.length > 0
          ? <MosaicChart rows={mosaicRows} />
          : <p className="self-center text-sm text-gray-500">No account holdings to show.</p>}
      </div>
    );
  }

  const donutInner: DonutSlice[] = familyRows.map((r, i) => ({ label: r.label, weight: r.a, color: familyColors[i] }));
  const donutOuter: DonutSlice[] = familyRows.map((r, i) => ({ label: r.label, weight: r.b, color: familyColors[i] }));

  // Row color keys only in the donut view — it encodes families purely by
  // color, so its table rows carry a swatch; radar/bar encodings don't need one.
  const tableRows: DriftRow[] = isBar
    ? subRows.map(r => ({ label: r.label, cur: r.a, tgt: r.b }))
    : familyRows.map((r, i) => ({
        label: r.label, cur: r.a, tgt: r.b,
        swatch: view === 'donut' ? familyColors[i] : undefined,
      }));

  return (
    <div>
      <div className="flex items-start flex-wrap justify-center" style={{ columnGap: 48, rowGap: 16 }}>
        {/* chart pane — fixed min-height (= the tallest view, the 264px bar
            chart) so switching views never reflows the layout below */}
        {/* Wider than a phone (the 9-class bar chart is ~510 px): the pane
            scrolls on its own and the page stays put (§5.10). m-auto centres
            the chart when it fits without clipping its left edge when it doesn't. */}
        <div
          className="relative flex items-center shrink-0 max-w-full overflow-x-auto"
          style={{ minWidth: 'min(300px, 100%)', minHeight: PANE_MIN_HEIGHT }}
        >
          <div className="m-auto shrink-0">
            {view === 'donut' && <DonutRings inner={donutInner} outer={donutOuter} size={232} total={total} />}
            {view === 'radar' && <RadarChart data={familyRows} size={270} aName="Current" bName="Target" total={total} />}
            {view === 'bar' && <BulletBars data={subRows} total={total} />}
          </div>
        </div>

        {/* table pane */}
        <div className="self-center" style={{ flex: '0 1 330px', minWidth: 270 }}>
          <DriftTable firstCol={isBar ? 'Asset class' : 'Family'} rows={tableRows} total={total} />
          <Caption view={view} />
        </div>
      </div>
    </div>
  );
}
