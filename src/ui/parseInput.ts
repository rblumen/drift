/**
 * parseInput.ts
 *
 * Parsing for the Strategy tab's free-text number fields (issues #307).
 * `parseFloat(x) || default` treated a typed 0 as "empty" and replaced it with
 * the default, and nothing bounded the result, so values the schema rejects on
 * the next load (negative weights, tolerance -5) could reach the store.
 *
 * Only a blank or non-numeric entry falls back to the default. Every result is
 * finite and clamped to the schema's range. Pure — no rounding here.
 */

/** Parse a percent-style entry (e.g. "5", "12.5"), clamped to [min, max]. */
export function parsePct(raw: string | undefined, fallback: number, min = 0, max = 100): number {
  const n = parseFloat(raw ?? '');
  const v = Number.isFinite(n) ? n : fallback;
  return Math.min(max, Math.max(min, v));
}

/** Parse a dollar entry, clamped to >= 0 (the schema allows any non-negative amount). */
export function parseUsd(raw: string | undefined, fallback: number): number {
  const n = parseFloat(raw ?? '');
  const v = Number.isFinite(n) ? n : fallback;
  return Math.max(0, v);
}
