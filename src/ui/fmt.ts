// Display formatting helpers — all rounding happens here, never in the engine.

// Sign and unit always follow the ROUNDED value (#343): a value that rounds to
// zero shows no minus ("$0", not "-$0"; "0.0%", not "-0.0%"), and a value that
// rounds up to the next unit's threshold takes that unit ("$1.00M", not "$1000.0k").

/** Drop a leading "-" from a formatted number whose digits are all zero, i.e. a
 *  small negative that rounded to zero. */
function noNegativeZero(s: string): string {
  return s.startsWith('-') && !/[1-9]/.test(s) ? s.slice(1) : s;
}

export function fmtUsd(n: number): string {
  return noNegativeZero(
    n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }),
  );
}

export function fmtUsdCents(n: number): string {
  return noNegativeZero(n.toLocaleString('en-US', { style: 'currency', currency: 'USD' }));
}

// Compact USD for dense contexts (household allocation table, chart legends —
// issue #216): thousands as "$446.4k", millions as "$1.24M", under $1,000 as
// a plain whole dollar. Negative values keep the sign in front of the "$"
// (matching fmtUsd's convention), never the unicode minus fmtDelta uses.
// Display-only rounding — never round the stored value (CLAUDE.md).
export function fmtUsdCompact(n: number): string {
  const abs = Math.abs(n);
  const thousands = (abs / 1_000).toFixed(1);
  let body: string;
  if (abs >= 1_000_000 || Number(thousands) >= 1_000) {
    body = `$${(abs / 1_000_000).toFixed(2)}M`;
  } else if (Math.round(abs) >= 1_000) {
    body = `$${thousands}k`;
  } else {
    body = `$${Math.round(abs)}`;
  }
  return noNegativeZero(`${n < 0 ? '-' : ''}${body}`);
}

export function fmtPct(n: number, decimals = 1): string {
  return noNegativeZero((n * 100).toFixed(decimals)) + '%';
}

/** A value already in percent units (0–100), e.g. a weights sum typed as
 *  percentages: `pct.toFixed(decimals) + '%'`. Use fmtPct for fractions. */
export function fmtPctValue(pct: number, decimals = 1): string {
  return noNegativeZero(pct.toFixed(decimals)) + '%';
}

/** Per-share price: "$" and two decimals, no thousands grouping (dense
 *  positions-table cells). */
export function fmtPrice(n: number): string {
  return `$${n.toFixed(2)}`;
}

/**
 * Signed drift label in percentage points, one decimal: "▲ +1.2", "▼−0.4".
 * `drift` is a fraction (current − target). The caller decides `neutral`
 * (its own dead-band) — a neutral drift gets no arrow. A drift that rounds to
 * 0.0 has no direction, so it gets neither arrow nor sign: "0.0". `gap` puts a space
 * between the arrow and the sign: 'always' (even with no arrow), 'arrow'
 * (only when there is an arrow) or 'none'.
 */
export function fmtDriftPp(drift: number, neutral: boolean, gap: 'always' | 'arrow' | 'none'): string {
  const shown = Math.abs(drift * 100).toFixed(1);
  const zero = Number(shown) === 0;
  const up = drift >= 0;
  const arrow = neutral || zero ? '' : up ? '▲' : '▼';
  const space = gap === 'always' || (gap === 'arrow' && arrow) ? ' ' : '';
  return `${arrow}${space}${zero ? '' : up ? '+' : '−'}${shown}`;
}

// "VOO", "VOO or IVV", "VOO, IVV or SPY" — the holdings an unresolved trade
// could be placed in, when the strategy leaves the choice open.
// With mode 'combine' no single holding covers the trade, so it takes two or
// more in any mix: "VOO and/or IVV" (#407).
export function fmtChoices(tickers: string[], mode: 'any' | 'combine' = 'any'): string {
  if (tickers.length <= 1) return tickers[0] ?? '';
  const joiner = mode === 'combine' ? 'and/or' : 'or';
  return `${tickers.slice(0, -1).join(', ')} ${joiner} ${tickers[tickers.length - 1]}`;
}

// The same label in pieces, so a screen can set the joining word ("or",
// "and/or") in a quieter style than the tickers. Joined, the pieces' text
// equals fmtChoices.
export function choiceParts(
  tickers: string[],
  mode: 'any' | 'combine' = 'any',
): Array<{ text: string; joiner: boolean }> {
  const word = mode === 'combine' ? 'and/or' : 'or';
  const last = tickers.length - 1;
  return tickers.flatMap((ticker, i) => {
    const part = { text: i < last - 1 ? `${ticker},` : ticker, joiner: false };
    return i === last - 1 ? [part, { text: word, joiner: true }] : [part];
  });
}

export function fmtDelta(n: number): string {
  const shown = fmtUsd(Math.abs(n));
  return (n >= 0 || shown === '$0' ? '+' : '−') + shown;
}

export function fmtShares(deltaUsd: number, price: number | undefined): string | null {
  if (!price || price <= 0) return null;
  const shares = Math.abs(deltaUsd) / price;
  return shares.toFixed(3) + ' sh';
}

// Human-readable asset class labels.
export const AC_LABEL: Record<string, string> = {
  US_TOTAL_MARKET:  'US Total Market',
  US_LARGE_CAP:     'US Large Cap',
  US_MID_CAP:       'US Mid Cap',
  US_SMALL_CAP:     'US Small Cap',
  DEVELOPED_INTL:   'Developed Intl',
  DEVELOPED_EUROPE: 'Developed Europe',
  DEVELOPED_PACIFIC: 'Developed Pacific',
  EMERGING_INTL:    'Emerging Intl',
  FIXED_INCOME:     'Fixed Income',
  US_TREASURY:      'US Treasury',
  US_CORP_BOND:     'US Corporate Bond',
  MUNI_BOND:        'Municipal Bond',
  TIPS:             'TIPS',
  INTL_BOND:        'International Bond',
  REAL_ESTATE:      'Real Estate',
  ALTERNATIVES:     'Alternatives',
  CRYPTO:           'Crypto',
  PRECIOUS_METALS:  'Precious Metals',
  CASH:             'Cash',
};

// Human-readable account type labels.
export const ACCT_TYPE_LABEL: Record<string, string> = {
  TAXABLE:         'Taxable',
  TRADITIONAL_IRA: 'Traditional IRA',
  ROTH_IRA:        'Roth IRA',
  FOUR_OH_ONE_K:   '401(k)',
  FIVE_TWENTY_NINE: '529',
  HSA:             'HSA',
  OTHER:           'Other',
};

// Short account-type labels for the dense kit-table tag pills (#194 designs
// 3a/3b use "Trad IRA"). Exhaustive over AccountType so adding a type is a
// compile error here rather than a silently blank tag.
export const ACCT_TYPE_TAG_LABEL: Record<
  'TAXABLE' | 'TRADITIONAL_IRA' | 'ROTH_IRA' | 'FOUR_OH_ONE_K' | 'FIVE_TWENTY_NINE' | 'HSA' | 'OTHER',
  string
> = {
  TAXABLE: 'Taxable', TRADITIONAL_IRA: 'Trad IRA', ROTH_IRA: 'Roth IRA',
  FOUR_OH_ONE_K: '401(k)', FIVE_TWENTY_NINE: '529', HSA: 'HSA', OTHER: 'Other',
};

// Account-type tag/swatch colours — the brand ramp, not the old rainbow
// (#194 kit, section 1d "Account-type tags — brand ramp, not rainbow"). Every
// type sits on the brand navy ramp except Taxable, which takes the accent ink
// to read as the one tax-exposed home. Consumed as a single swatch/dot colour
// (Import composition donut) and as the text colour of account-type tag pills.
export const ACCT_TYPE_COLOR: Record<string, string> = {
  TAXABLE:          '#b84a06', // accent ink (the lone taxable home)
  TRADITIONAL_IRA:  '#082855', // brand ink
  ROTH_IRA:         '#0d3e7a', // brand 600
  FOUR_OH_ONE_K:    '#1a5fa0', // brand 500
  FIVE_TWENTY_NINE: '#5b96cc', // brand 300
  HSA:              '#2e72b4', // brand 400
  OTHER:            '#8792a0', // muted-2
};

// Human-readable placement-target labels and chart colours. Beyond the three coarse
// tax-treatment buckets (used by the Classify/Results charts), the intermediate tiers and
// account-type leaves let placement rules name a specific home (issue #89).
export const BUCKET_LABEL: Record<string, string> = {
  TAXABLE:        'Taxable',
  TAX_ADVANTAGED: 'Tax-Advantaged',
  EDUCATION:      'Education (529)',
  // Issue #89 placement tiers and account-type leaves.
  TAX_DEFERRED:    'Tax-Deferred (Traditional/401k)',
  TAX_FREE:        'Tax-Free (Roth/HSA)',
  TRADITIONAL_IRA: 'Traditional IRA',
  ROTH_IRA:        'Roth IRA',
  FOUR_OH_ONE_K:   '401(k)',
  HSA:             'HSA',
  FIVE_TWENTY_NINE: '529 Plan',
  OTHER:           'Other',
};

// Placement-bucket swatch colours — brand ramp + accent, matching the
// account-type tags (#194 kit). Taxable takes the accent ink; tax-advantaged
// the brand; education a lighter brand step (no rainbow pink).
export const BUCKET_COLOR: Record<string, string> = {
  TAXABLE:       '#b84a06', // accent ink
  TAX_ADVANTAGED: '#0d3e7a', // brand 600
  EDUCATION:     '#5b96cc', // brand 300
};

// Chart colours for asset classes — brand-tuned data-viz palette (issue #150).
//
// SOURCE OF TRUTH: this map is the per-asset-class palette. The five --dv-*
// family-anchor variables in src/index.css mirror the top-level family colours
// here (US, developed-intl, emerging, bond, alternatives) for CSS-only chrome;
// keep them in sync when these change.
//
// Design: each asset FAMILY keeps a distinct hue for legibility across up to 19
// slices, but every hue is retuned to sit with the landing-page brand — the navy
// ramp (#082855 → #2e72b4) plus burnt orange (#e8600a) on warm paper. Parents are
// darkest; children are lightness/hue steps within the family. Siblings and
// cross-family neighbours are kept perceptually distinct at 16px legend-dot sizes;
// every colour stays visible against white.
export const AC_COLOR: Record<string, string> = {
  // US equities — the brand navy ramp itself (parent darkest → children lighter).
  US_TOTAL_MARKET:  '#082855', // brand ink (navy, darkest)
  US_LARGE_CAP:     '#0d3e7a', // brand 600
  US_MID_CAP:       '#1a5fa0', // brand 500
  US_SMALL_CAP:     '#2e72b4', // brand 400
  // Developed intl — muted steel/slate-blue, separable from the US navy ramp.
  DEVELOPED_INTL:   '#3a6b8c', // steel blue (parent)
  DEVELOPED_EUROPE: '#5a8cab', // steel blue, lighter
  DEVELOPED_PACIFIC: '#7ba7c2', // steel blue, lightest
  // Emerging — its own desaturated blue-teal, distinct from both blue families.
  EMERGING_INTL:    '#2c8c85', // desaturated teal
  // Bonds — earthy ochre/gold/tan family with real lightness spread (six values).
  FIXED_INCOME:     '#8a6d1f', // deep ochre (parent)
  US_TREASURY:      '#a8842c', // ochre
  US_CORP_BOND:     '#c9a63f', // gold
  MUNI_BOND:        '#dcb851', // light gold
  TIPS:             '#e8ca73', // pale gold
  INTL_BOND:        '#ecd694', // tan (lightest — still visible on white)
  // Real estate — muted slate-green / olive.
  REAL_ESTATE:      '#5f7a54', // olive
  // Alternatives — the burnt-orange family anchored on the brand accent.
  ALTERNATIVES:     '#e8600a', // burnt orange (brand accent, parent)
  CRYPTO:           '#9c3408', // deep rust
  PRECIOUS_METALS:  '#c67f30', // golden-bronze (kept clear of the bond golds)
  // Cash — warm gray.
  CASH:             '#8a8175', // warm gray
};

// Per-account series palette for the Import "By account" composition pie
// (#194 owner-queued color fix #2). Replaces the old bright-Tailwind defaults
// (sky-400/emerald-400/amber-400/red-400/violet-400/…) with a brand-derived
// ramp: the navy steps, the accent, plus the steel/slate/teal/gold tones drawn
// from AC_COLOR's established family anchors. Assigned round-robin to accounts,
// so consecutive entries are ordered to stay perceptually distinct at
// pie-slice size (navy → accent → teal → gold → steel → rust → olive → slate).
export const ACCOUNT_SERIES_COLORS = [
  '#0d3e7a', // brand 600 (navy)
  '#e8600a', // accent (burnt orange)
  '#2c8c85', // desaturated teal (EM anchor)
  '#c9a63f', // gold (bond family)
  '#3a6b8c', // steel blue (developed-intl anchor)
  '#9c3408', // deep rust (crypto)
  '#5f7a54', // olive (real-estate)
  '#5b96cc', // brand 300 (light slate-blue)
];

// FAMILY-level chart colours (issue #150). Distinct from the per-class AC_COLOR
// map above: this is the strict landing-page CLS ramp (see src/ui/LandingPage.tsx),
// the official family-level dataviz palette for family-rollup charts. It mirrors
// the --dv-* variables in src/index.css — keep the two in sync.
// Consumed by the radar/bar/donut family-allocation charts landing in issue #98.
export const FAMILY_COLOR: Record<string, string> = {
  US:    '#082855', // US equities family (brand navy, landing CLS[0])
  INTL:  '#0d3e7a', // developed intl family (landing CLS[1])
  EM:    '#1a5fa0', // emerging intl family (landing CLS[2])
  BONDS: '#2e72b4', // fixed-income family (landing CLS[3])
  ALTS:  '#e8600a', // alternatives family (brand accent, landing CLS[4])
  CASH:  '#8a8175', // cash — warm gray (matches AC_COLOR.CASH)
};

// ── Family rollup (issue #98) ─────────────────────────────────────────────────
// The radar and donut allocation views collapse the 19-way AssetClass breakdown
// into five brand families (+ cash when material). This is the pure mapping the
// design handoff calls for: Record<AssetClass, number> → per-family weights.

// The five stable families the radar/donut always show, in spoke order
// (US → Intl → EM → Bonds → Alts). Cash is appended only when material.
export const ALLOCATION_FAMILIES = ['US', 'INTL', 'EM', 'BONDS', 'ALTS', 'CASH'] as const;
export type AllocationFamily = (typeof ALLOCATION_FAMILIES)[number];

// Which family each asset class rolls up into. Parent classes and their children
// map to the same family, so summing every class into its family double-counts
// nothing: a valid weight map carries weight on the parent OR its leaves, never
// both for the same dollars.
export const FAMILY_OF: Record<string, AllocationFamily> = {
  US_TOTAL_MARKET:  'US',
  US_LARGE_CAP:     'US',
  US_MID_CAP:       'US',
  US_SMALL_CAP:     'US',
  DEVELOPED_INTL:   'INTL',
  DEVELOPED_EUROPE: 'INTL',
  DEVELOPED_PACIFIC: 'INTL',
  EMERGING_INTL:    'EM',
  FIXED_INCOME:     'BONDS',
  US_TREASURY:      'BONDS',
  US_CORP_BOND:     'BONDS',
  MUNI_BOND:        'BONDS',
  TIPS:             'BONDS',
  INTL_BOND:        'BONDS',
  REAL_ESTATE:      'ALTS',
  ALTERNATIVES:     'ALTS',
  CRYPTO:           'ALTS',
  PRECIOUS_METALS:  'ALTS',
  CASH:             'CASH',
};

// Short family labels shown on radar spokes / donut legend.
export const FAMILY_LABEL: Record<AllocationFamily, string> = {
  US: 'US', INTL: 'Intl', EM: 'EM', BONDS: 'Bonds', ALTS: 'Alts', CASH: 'Cash',
};

// Short asset-class labels for the bar view's cramped x-axis (issue #98). Falls
// back to AC_LABEL when a class isn't listed.
export const AC_SHORT_LABEL: Record<string, string> = {
  US_TOTAL_MARKET:  'US Mkt',
  US_LARGE_CAP:     'US Lg',
  US_MID_CAP:       'US Mid',
  US_SMALL_CAP:     'US Sm',
  DEVELOPED_INTL:   'Intl',
  DEVELOPED_EUROPE: 'Europe',
  DEVELOPED_PACIFIC: 'Pacific',
  EMERGING_INTL:    'EM',
  FIXED_INCOME:     'Bonds',
  US_TREASURY:      'Treas',
  US_CORP_BOND:     'Corp',
  MUNI_BOND:        'Muni',
  TIPS:             'TIPS',
  INTL_BOND:        'Intl Bd',
  REAL_ESTATE:      'REIT',
  ALTERNATIVES:     'Alts',
  CRYPTO:           'Crypto',
  PRECIOUS_METALS:  'Metals',
  CASH:             'Cash',
};

type FamilyWeights = Record<AllocationFamily, number>;

// Cash appears as a sixth spoke/bar only when its weight in either series is
// material; below this it is folded away (design: > 0.5%).
export const CASH_MATERIAL_THRESHOLD = 0.005;

/**
 * Roll a per-asset-class weight map up to the five brand families (US / Intl /
 * EM / Bonds / Alts). Missing classes count as 0. Weight on a parent class and
 * on its children both land in the same family, so no dollars are double-counted.
 * Pure — safe to call from render.
 */
export function rollupFamilies(weights: Partial<Record<string, number>>): FamilyWeights {
  const out: FamilyWeights = { US: 0, INTL: 0, EM: 0, BONDS: 0, ALTS: 0, CASH: 0 };
  for (const [ac, w] of Object.entries(weights)) {
    const fam = FAMILY_OF[ac];
    if (fam && w) out[fam] += w;
  }
  return out;
}

/**
 * The families to plot for a current/target (or before/after) pair, in spoke
 * order. Always the five equity/bond/alt families; CASH is appended only when
 * either series carries a material cash weight (> {@link CASH_MATERIAL_THRESHOLD}).
 */
export function activeFamilies(a: FamilyWeights, b: FamilyWeights): AllocationFamily[] {
  const base: AllocationFamily[] = ['US', 'INTL', 'EM', 'BONDS', 'ALTS'];
  if (a.CASH > CASH_MATERIAL_THRESHOLD || b.CASH > CASH_MATERIAL_THRESHOLD) base.push('CASH');
  return base;
}
