import type { AssetClass, FundDecomposition } from '../engine/types.js';

// Built-in splits for total-international funds (#417).
//
// These funds hold developed AND emerging markets, so counting one as a single
// class (all developed) understates the household's emerging-markets holding.
// The split is applied automatically; the user can replace it with their own
// mix, or count the fund as one class, on the Classify tab.
//
// The numbers are ESTIMATES: index weights move with markets. Review them about
// once a year against the sources below, and update `asOf`.
//
// Sources (read December 2026):
//  • FTSE-index funds: Vanguard's region exposure for its FTSE ex-US funds showed
//    emerging markets at 25.7% (30 Oct 2026) and 26.4% (30 Jun 2026). FTSE counts
//    South Korea as a developed market.
//  • MSCI-index funds: no published total was found. The figure is derived from
//    the FTSE one by moving South Korea to emerging, as MSCI classifies it, and
//    checked against country weights: iShares IXUS listed Taiwan 7.88%, China
//    5.78%, South Korea 5.68% and India 4.77% on 8 Dec 2026 (24.1% in those four
//    alone), against Vanguard VXUS's Taiwan 9.3%, China 6.9% and India 4.3%
//    (20.5%) inside its roughly 26% total on 30 Sep 2026.
//  • Fidelity ZERO International follows Fidelity's own index, which holds South
//    Korea alongside the emerging markets; it uses the MSCI-style figure.

const FTSE_SPLIT: FundDecomposition = { DEVELOPED_INTL: 0.74, EMERGING_INTL: 0.26 };
const MSCI_SPLIT: FundDecomposition = { DEVELOPED_INTL: 0.70, EMERGING_INTL: 0.30 };

export interface BuiltinBlend {
  /** Fund name, shown when the import carries no description. */
  label: string;
  composition: FundDecomposition;
  /** The class the fund counts as when the user opts out of the split. */
  singleClass: AssetClass;
}

export const BUILTIN_BLEND_AS_OF = 'December 2026';

const fund = (label: string, composition: FundDecomposition): BuiltinBlend =>
  ({ label, composition, singleClass: 'DEVELOPED_INTL' });

export const TOTAL_INTERNATIONAL_FUNDS: Readonly<Record<string, BuiltinBlend>> = {
  // FTSE Global All Cap ex US
  VXUS:  fund('Vanguard Total International Stock ETF', FTSE_SPLIT),
  VTIAX: fund('Vanguard Total International Stock Index Admiral', FTSE_SPLIT),
  VGTSX: fund('Vanguard Total International Stock Index Investor', FTSE_SPLIT),
  VTSNX: fund('Vanguard Total International Stock Index Institutional', FTSE_SPLIT),
  VTPSX: fund('Vanguard Total International Stock Index Institutional Plus', FTSE_SPLIT),
  // FTSE All-World ex US
  VEU:   fund('Vanguard FTSE All-World ex-US ETF', FTSE_SPLIT),
  VFWAX: fund('Vanguard FTSE All-World ex-US Index Admiral', FTSE_SPLIT),
  // MSCI ACWI ex USA (IMI)
  IXUS:  fund('iShares Core MSCI Total International Stock ETF', MSCI_SPLIT),
  ACWX:  fund('iShares MSCI ACWI ex U.S. ETF', MSCI_SPLIT),
  FTIHX: fund('Fidelity Total International Index', MSCI_SPLIT),
  // Fidelity Global ex U.S. Index
  FZILX: fund('Fidelity ZERO International Index', MSCI_SPLIT),
};

/** The built-in blend for a ticker, or undefined. */
export function builtinBlendFor(ticker: string): BuiltinBlend | undefined {
  return TOTAL_INTERNATIONAL_FUNDS[ticker.toUpperCase()];
}

/**
 * The fund splits the engine should use: the user's own, plus the built-in
 * split for every known fund the user has not decided about. A user's own split
 * wins, and so does a class the user assigned to the ticker (that is how they
 * opt out and count the fund as one class).
 *
 * Returns the user's map itself when nothing is added, so callers can memoize.
 */
export function withBuiltinBlends(
  userDecompositions: Record<string, FundDecomposition>,
  tickerOverrides: Record<string, AssetClass> = {},
): Record<string, FundDecomposition> {
  let out: Record<string, FundDecomposition> | null = null;
  for (const [ticker, blend] of Object.entries(TOTAL_INTERNATIONAL_FUNDS)) {
    if (userDecompositions[ticker] || tickerOverrides[ticker]) continue;
    out ??= { ...userDecompositions };
    out[ticker] = blend.composition;
  }
  return out ?? userDecompositions;
}
