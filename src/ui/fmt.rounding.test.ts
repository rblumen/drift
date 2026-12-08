import { describe, it, expect } from 'vitest';
import { fmtUsd, fmtUsdCents, fmtUsdCompact, fmtPct, fmtPctValue, fmtDelta, fmtDriftPp } from './fmt';

// #343: sign and unit come from the ROUNDED value, so a tiny negative never
// renders as "-$0" / "-0.0%" and a value that rounds up to the next unit
// never renders as "$1000.0k".

describe('fmt: no negative zero after rounding (#343)', () => {
  it.each([
    ['fmtUsd', fmtUsd(-0.4), '$0'],
    ['fmtUsd', fmtUsd(-0), '$0'],
    ['fmtUsd', fmtUsd(-0.5), '-$1'],
    ['fmtUsdCents', fmtUsdCents(-0.004), '$0.00'],
    ['fmtUsdCents', fmtUsdCents(-0.006), '-$0.01'],
    ['fmtUsdCompact', fmtUsdCompact(-0.3), '$0'],
    ['fmtUsdCompact', fmtUsdCompact(-0.6), '-$1'],
    ['fmtPct', fmtPct(-0.0004), '0.0%'],
    ['fmtPct', fmtPct(-0.00004, 2), '0.00%'],
    ['fmtPct', fmtPct(-0.0006), '-0.1%'],
    ['fmtPctValue', fmtPctValue(-0.04), '0.0%'],
    ['fmtPctValue', fmtPctValue(-0.06), '-0.1%'],
    ['fmtDelta', fmtDelta(-0.4), '+$0'],
    ['fmtDelta', fmtDelta(-0.6), '−$1'],
    ['fmtDriftPp', fmtDriftPp(-0.0004, false, 'arrow'), '0.0'],
    ['fmtDriftPp', fmtDriftPp(-0.0004, true, 'none'), '0.0'],
    ['fmtDriftPp', fmtDriftPp(0.0004, false, 'always'), ' 0.0'],
    ['fmtDriftPp', fmtDriftPp(0, false, 'arrow'), '0.0'],
    ['fmtDriftPp', fmtDriftPp(-0.0006, false, 'arrow'), '▼ −0.1'],
  ])('%s → %s', (_name, actual, expected) => {
    expect(actual).toBe(expected);
  });
});

describe('fmtUsdCompact: unit follows the rounded value (#343)', () => {
  it.each([
    [999.4, '$999'],
    [999.5, '$1.0k'],
    [-999.5, '-$1.0k'],
    [999_949, '$999.9k'],
    [999_950, '$1.00M'],
    [999_999, '$1.00M'],
    [-999_999, '-$1.00M'],
  ])('%d → %s', (n, expected) => {
    expect(fmtUsdCompact(n)).toBe(expected);
  });
});
