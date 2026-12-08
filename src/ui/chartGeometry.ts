// Shared pie/arc geometry for the SVG charts (PieChart, WeightPie) and the
// exported report's inline SVGs (#343). Angles are in degrees, clockwise from
// 12 o'clock. Pure: no React, no DOM.

/** Point on a circle at `deg` degrees clockwise from 12 o'clock. */
export function polarXY(cx: number, cy: number, r: number, deg: number): { x: number; y: number } {
  const rad = (deg - 90) * (Math.PI / 180);
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

/** A sweep at least this wide is drawn as a full circle (an arc can't end
 *  where it starts). */
const FULL_CIRCLE_DEG = 359.999;

/** `n` as an SVG coordinate: as-is, or fixed to `digits` decimals. */
const coord = (n: number, digits?: number) => (digits === undefined ? String(n) : n.toFixed(digits));

/**
 * Pie-slice path: centre → arc edge → close. `digits` fixes the arc end-point
 * coordinates to that many decimals (smaller markup); omit for full precision.
 */
export function slicePath(cx: number, cy: number, r: number, startDeg: number, endDeg: number, digits?: number): string {
  if (endDeg - startDeg >= FULL_CIRCLE_DEG) {
    return `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${coord(cx - 0.001, digits === undefined ? undefined : 3)} ${cy - r} Z`;
  }
  const s = polarXY(cx, cy, r, startDeg);
  const e = polarXY(cx, cy, r, endDeg);
  const large = endDeg - startDeg > 180 ? 1 : 0;
  return `M ${cx} ${cy} L ${coord(s.x, digits)} ${coord(s.y, digits)} A ${r} ${r} 0 ${large} 1 ${coord(e.x, digits)} ${coord(e.y, digits)} Z`;
}

/** Donut-ring segment between radii `outerR` and `innerR` (end points fixed to
 *  2 decimals); a full sweep draws the whole ring. */
export function annularPath(
  cx: number, cy: number, outerR: number, innerR: number, startDeg: number, endDeg: number,
): string {
  const pt = (deg: number, r: number) => polarXY(cx, cy, r, deg);
  if (endDeg - startDeg >= FULL_CIRCLE_DEG) {
    const oT = pt(0, outerR), oB = pt(180, outerR), iT = pt(0, innerR), iB = pt(180, innerR);
    return `M${oT.x} ${oT.y} A${outerR} ${outerR} 0 1 1 ${oB.x} ${oB.y} A${outerR} ${outerR} 0 1 1 ${oT.x} ${oT.y} M${iT.x} ${iT.y} A${innerR} ${innerR} 0 1 0 ${iB.x} ${iB.y} A${innerR} ${innerR} 0 1 0 ${iT.x} ${iT.y} Z`;
  }
  const oS = pt(startDeg, outerR), oE = pt(endDeg, outerR), iS = pt(startDeg, innerR), iE = pt(endDeg, innerR);
  const lg = endDeg - startDeg > 180 ? 1 : 0;
  const f = (n: number) => n.toFixed(2);
  return `M${f(oS.x)} ${f(oS.y)} A${outerR} ${outerR} 0 ${lg} 1 ${f(oE.x)} ${f(oE.y)} L${f(iE.x)} ${f(iE.y)} A${innerR} ${innerR} 0 ${lg} 0 ${f(iS.x)} ${f(iS.y)} Z`;
}
