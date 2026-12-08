import { fmtPct, fmtUsd } from './fmt';
import { slicePath } from './chartGeometry';

export interface PieSlice {
  label: string;
  value: number;
  color: string;
}

interface Props {
  slices: PieSlice[];
  /** Optional heading displayed above the chart. */
  title?: string;
  /** Diameter of the SVG in px (default 112). */
  size?: number;
}

export function PieChart({ slices, title, size = 112 }: Props) {
  const total = slices.reduce((s, sl) => s + sl.value, 0);
  if (total === 0) return null;

  const cx = size / 2;
  const cy = size / 2;
  const r  = size / 2 - 6;
  let cursor = 0;

  // Screen-reader summary: the per-slice <title>s are only reachable on hover,
  // so give the chart a single text alternative describing every slice.
  const summary = slices
    .map(sl => `${sl.label} ${fmtPct(sl.value / total, 0)}`)
    .join(', ');
  const ariaLabel = `${title ? `${title}. ` : ''}Allocation: ${summary}`;

  return (
    <div className="space-y-2">
      {title && (
        <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">{title}</p>
      )}
      <div className="flex items-center gap-5">
        {/* SVG pie */}
        <svg width={size} height={size} className="shrink-0" role="img" aria-label={ariaLabel}>
          {slices.map((sl, i) => {
            const deg  = (sl.value / total) * 360;
            const path = slicePath(cx, cy, r, cursor, cursor + deg);
            cursor += deg;
            return (
              <path key={i} d={path} fill={sl.color} stroke="white" strokeWidth={2}>
                <title>
                  {sl.label}: {fmtUsd(sl.value)} ({fmtPct(sl.value / total)})
                </title>
              </path>
            );
          })}
        </svg>

        {/* Legend */}
        <div className="space-y-1.5 min-w-0 flex-1">
          {slices.map((sl, i) => (
            <div key={i} className="flex items-center gap-2 text-xs min-w-0">
              <span className="w-2 h-2 rounded-sm shrink-0" style={{ backgroundColor: sl.color }} />
              <span className="text-gray-600 truncate">{sl.label}</span>
              <span className="ml-auto text-gray-400 tabular-nums shrink-0">
                {fmtUsd(sl.value)} ({fmtPct(sl.value / total)})
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
