export type AssetClass =
  | 'US_TOTAL_MARKET'
  | 'US_LARGE_CAP'
  | 'US_MID_CAP'
  | 'US_SMALL_CAP'
  | 'DEVELOPED_INTL'
  | 'DEVELOPED_EUROPE'
  | 'DEVELOPED_PACIFIC'
  | 'EMERGING_INTL'
  | 'FIXED_INCOME'
  | 'US_TREASURY'
  | 'US_CORP_BOND'
  | 'MUNI_BOND'
  | 'TIPS'
  | 'INTL_BOND'
  | 'REAL_ESTATE'
  | 'ALTERNATIVES'
  | 'CRYPTO'
  | 'PRECIOUS_METALS'
  | 'CASH';

/** One number per asset class: dollar values or weights. */
export type ClassValues = Record<AssetClass, number>;
/** ClassValues per account, keyed by account id. */
export type ValuesByAccount = Record<string, ClassValues>;

export type FundDecomposition = Partial<Record<AssetClass, number>>;

export type AccountType =
  | 'TAXABLE'
  | 'TRADITIONAL_IRA'
  | 'ROTH_IRA'
  | 'FOUR_OH_ONE_K'
  | 'FIVE_TWENTY_NINE'
  | 'HSA'
  | 'OTHER';

// Placement buckets group account types by tax treatment. This coarse triple is the
// engine's *tax-treatment* vocabulary: what `accountBucket()` returns and what the
// tax-sale logic and withdrawal eligibility key on. Unchanged by #89.
export type PlacementBucket = 'TAXABLE' | 'TAX_ADVANTAGED' | 'EDUCATION';

// A specific-account placement leaf (issue #89 Phase 2): `account:<accountId>`. Kept as a
// prefixed string rather than a tagged object so the PlacementTarget union stays
// string-based — comparable, array-friendly, and Zod-validatable. Build/parse via the
// accountTarget / accountIdOf helpers in placementHierarchy.ts.
export type AccountPlacementTarget = `account:${string}`;

// A placement *preference* a strategy may express (issue #89). Generalizes the flat
// PlacementBucket into a tree node that can be a broad tax-treatment bucket, an
// intermediate bucket (tax-deferred vs tax-free), a specific account type, or a specific
// account (Phase 2). An account satisfies a node by type (placementHierarchy.ts) or, for
// an account leaf, by id. `Strategy.placement` holds ordered lists of these.
export type PlacementTarget =
  | PlacementBucket
  | 'TAX_DEFERRED'
  | 'TAX_FREE'
  | AccountType
  | AccountPlacementTarget;

export const ALL_ASSET_CLASSES: readonly AssetClass[] = [
  'US_TOTAL_MARKET',
  'US_LARGE_CAP',
  'US_MID_CAP',
  'US_SMALL_CAP',
  'DEVELOPED_INTL',
  'DEVELOPED_EUROPE',
  'DEVELOPED_PACIFIC',
  'EMERGING_INTL',
  'FIXED_INCOME',
  'US_TREASURY',
  'US_CORP_BOND',
  'MUNI_BOND',
  'TIPS',
  'INTL_BOND',
  'REAL_ESTATE',
  'ALTERNATIVES',
  'CRYPTO',
  'PRECIOUS_METALS',
  'CASH',
] as const;

export interface Account {
  id: string;
  name: string;
  institution: string;
  type: AccountType;
  newCash?: number;
  // If set, only tickers on this list (and their derived asset classes) can be
  // held in this account. Absent = unrestricted. Use for 401k-style fixed menus.
  availableTickers?: string[];
  // Explicit asset-class whitelist. Takes precedence over availableTickers when set.
  // Use when you know which classes an account permits without a full ticker list.
  allowedAssetClasses?: AssetClass[];
  // Classes to fill in this account before other eligible accounts within the same
  // bucket. Use to concentrate a low-liquidity class (e.g. ALTERNATIVES) in one
  // specific account. Gracefully spills to other eligible accounts if capacity is
  // exhausted.
  concentrateClasses?: AssetClass[];
  /** When true, the account is counted in all totals/weights but excluded from
   *  trade suggestions entirely (zero rebalancing capacity). */
  locked?: boolean;
  /** When false, this account will not receive a share of household free cash.
   *  Use when a contribution limit is reached (e.g. Roth IRA maxed for the year).
   *  Per-account newCash already in the account is still deployed normally. */
  acceptsDeposits?: boolean;
  /** Cap on the household free-cash share this account may receive, in dollars.
   *  undefined = unlimited (the default). 0 is functionally equivalent to closed.
   *  Ignored when acceptsDeposits === false. Does not constrain per-account newCash
   *  (a fact the user asserts) or internal rebalancing buys — only the Step 0
   *  free-cash distribution. A static "remaining capacity" figure the user maintains;
   *  there is no calendar/year awareness. */
  depositLimitUsd?: number;
  /** Withdrawal-side mirror of acceptsDeposits (issue #14). When false, the
   *  account is Restricted: no *additional* (discretionary) drawdown sells are
   *  routed here. When undefined the engine derives a default from the account
   *  type — taxable is eligible, tax-advantaged is restricted (early-withdrawal
   *  penalties). RMDs (rmdDueUsd) are still taken regardless of this flag. */
  acceptsWithdrawals?: boolean;
  /** Drain order for the additional (discretionary) drawdown — lower is drained
   *  first. Seeded from the account type (taxable → traditional → Roth) but
   *  user-editable to deviate. */
  withdrawalPriority?: number;
  /** Required Minimum Distribution due this year, entered manually (no age model).
   *  Taken first, before any additional drawdown, regardless of eligibility; added
   *  on top of the additional amount to form the total withdrawal. */
  rmdDueUsd?: number;
  /** Owner labels: ids into AppState.people (spec-households R3.3). Several ids
   *  means joint. Display and filtering only — the engine never reads it. */
  ownerPersonIds?: string[];
}

export interface Position {
  accountId: string;
  ticker: string;
  description?: string;
  marketValue: number;
  price?: number;
  /** When true, this holding counts in totals but is excluded from trades —
   *  only the unlocked portion of each (account, class) slot is rebalanced. */
  locked?: boolean;
  /** Set when a field on this position was hand-edited after import. Display-only. */
  edited?: boolean;
  /** Epoch ms when this position was last created/confirmed by an import or hand-edited
   *  (issue #212). Display-only metadata — the engine's math never reads it. Absent means
   *  "not tracked yet" (e.g. a save from before this field existed); no migration backfill
   *  is performed. Account-level freshness and the per-row lag marker are both *derived*
   *  from this field (see src/ingest/freshness.ts) rather than stored separately. */
  lastUpdatedAt?: number;
  /** Epoch ms, on this device's clock, when a hand edit replaced a linked account's synced
   *  set (#387). Display-only: it never decides which copy wins (that stays on
   *  `lastUpdatedAt`) and the engine never reads it. Freshness shows the later of the two. */
  editedAt?: number;
  /** Aggregate cost basis for this holding, in dollars. Only meaningful for
   *  positions in TAXABLE accounts; ignored elsewhere. Used by the tax-adjusted
   *  allocation feature (issue #7) to value the position at
   *  `marketValue − marginalRateLTCG × max(0, marketValue − costBasis)`.
   *  When undefined for a taxable position with tax adjustment enabled, the
   *  engine falls back to `B = V` (no haircut, conservative) and emits
   *  MISSING_COST_BASIS so the user can fill it in. */
  costBasis?: number;
}

export interface Strategy {
  targets: ClassValues; // weights summing to 1.0
  // Preferred placement targets, in order (issue #89). A target may be a broad
  // tax-treatment bucket (TAX_ADVANTAGED), an intermediate bucket (TAX_DEFERRED /
  // TAX_FREE), or a specific account type. An empty array means "no preference" — the
  // class has no required placement and the greedy fill assigns it wherever capacity is
  // largest, without emitting a PLACEMENT_SPILLOVER flag. A missing entry falls back to
  // the default preference.
  placement: Record<AssetClass, PlacementTarget[]>;
  toleranceAbs: number;  // e.g. 0.05 → ignore drift within ±5 percentage points
  /** Relative band: a class drifts by this fraction of its own target weight
   *  (e.g. 0.25 ⇒ 25% of target). Effective per-class tolerance is
   *  min(toleranceAbs, toleranceRel × target[ac]) — the tighter of the two
   *  bands wins. The saved-state schema defaults it to 0.25 (the Bogleheads / Swedroe
   *  5/25 rule). */
  toleranceRel: number;
  /** Target band as a fraction of the trigger tolerance (issue #42). The trigger
   *  band (toleranceAbs / toleranceRel) decides *whether* a class has drifted far
   *  enough to rebalance; this fraction decides *how close to ideal* the engine
   *  lands once it does. The trade-count-minimization pass (step 8.6) may only drop
   *  a corrective trade if the class still sits within `targetTolerance` =
   *  fraction × effectiveTolerance — a tighter band than the trigger — so rebalances
   *  leave drift headroom instead of parking classes at the trigger edge (where the
   *  next tiny move re-triggers). Range (0, 1]; 1.0 reproduces the pre-#42 behavior
   *  (target band = trigger band). The saved-state schema defaults it to 0.5 (half the
   *  threshold). */
  rebalanceTargetFraction: number;
  minTradeUsd: number;   // suppress dust trades below this dollar amount
  /** When true (default), exhaust rebalancing inside tax-advantaged accounts before
   *  recommending any taxable-account sale. Set false to disable the redirect and
   *  surface TAXABLE_REBALANCE_AVOIDABLE flags showing the gains that could be saved. */
  preferTaxAdvantagedRebalance: boolean;
  /** When true (default), Step 8.8 may collapse several per-class buys in an account
   *  into a single purchase of a blended fund the account
   *  already holds, when the fund's known composition covers the buy direction
   *  (issue #49). Only funds currently held in the account with a decomposition are
   *  candidates — the engine never invents a fund the user doesn't own. Set false
   *  to always emit per-class individual buys. */
  preferCompositeBuys: boolean;
  /** Tax-adjusted allocation mode (issue #7). When enabled, account balances are
   *  scaled to their after-tax values before drift detection and target sizing,
   *  so a "60/40" allocation refers to 60/40 of *after-tax* wealth rather than
   *  nominal market value. Trades are emitted in nominal dollars (what the user
   *  actually transacts), but their sizing reflects the tax-adjusted targets.
   *  Per-account-type treatment:
   *    Roth / HSA / 529:  100% of face value (assumes qualified withdrawals).
   *    Traditional / 401k: V × (1 − effectiveRateAtRetirement).
   *    Taxable: V − marginalRateLTCG × max(0, V − costBasis), per position.
   *  See PRINCIPLES.md and engine/taxAdjust.ts. */
  taxAdjustment?: {
    enabled: boolean;
    /** Expected effective tax rate in retirement (not today's marginal), used to
     *  haircut Traditional / 401k balances. Typically lower than working-age
     *  marginal because the full balance is drawn across multiple brackets. */
    effectiveRateAtRetirement: number;
    /** Long-term capital gains rate applied to unrealized gains in taxable
     *  accounts. Federal LTCG only — state tax and NIIT are out of scope (v1). */
    marginalRateLTCG: number;
  };
}

export interface Trade {
  accountId: string;
  assetClass: AssetClass;
  deltaUsd: number;        // + = buy, − = sell
  inTaxableAccount: boolean;
  /** Blended-fund routing hint (issue #40). When set, the resolver routes this
   *  trade to the named ticker unconditionally. Used by Step 8.7 to bind sub-class
   *  sells to the specific blended fund being proportionally liquidated, and by
   *  Step 8.8 (issue #49) to bind composite-buy legs to the blended fund bought. */
  forceTicker?: string;
  /** Tickers the resolver must NOT consider for this trade. Set by Step 8.7 on
   *  compensating buys so the buy-back of an over-sold sub-class can't get routed
   *  back to the blended fund the engine just told the user to sell. */
  excludeTickers?: string[];
}

export interface ResolvedTrade extends Trade {
  // The specific fund to execute this trade against, when uniquely determinable
  // from the account's current holdings. Absent for greenfield buys (no existing
  // position covers the class) or when multiple positions are ambiguous.
  ticker?: string;
  // Set on a ticker-less trade when two or more holdings in the account could
  // carry it and the strategy does not say which (e.g. a sell at the Alternatives
  // level with both a crypto and a metals fund held). Each is a valid choice; the
  // UI shows them as "X or Y". Unlocked holdings only, largest first.
  candidateTickers?: string[];
  // How the candidates relate to a sell (#407). Absent or 'any': any one of them
  // covers the whole trade ("X or Y"). 'combine': no single one does, so it takes
  // two or more, in any mix ("X and/or Y"). Buys are always 'any'.
  candidateMode?: 'any' | 'combine';
  // Set when a single blended fund (e.g. a US_TOTAL_MARKET ETF) covers several
  // engine-level asset-class trades. Lists each constituent trade so the UI can
  // explain what the merged amount represents.
  mergedFrom?: Array<{ assetClass: AssetClass; deltaUsd: number }>;
}

export interface RebalanceResult {
  householdValue: number;
  currentWeights: ClassValues;
  targetWeights: ClassValues;
  projectedWeights: ClassValues;
  /** Tax-adjusted parallel view (issue #7). Populated when
   *  strategy.taxAdjustment.enabled. Undefined otherwise so callers that don't
   *  care about the feature can ignore it entirely. All weights and values are
   *  expressed in after-tax dollars; trades themselves remain nominal. */
  taxAdjusted?: {
    householdValue: number;
    currentWeights: ClassValues;
    projectedWeights: ClassValues;
  };
  /** Per-account current value by asset class (before trades). Excludes unmapped positions.
   *  This is the engine's *allocation* lens: rollup redistributes parent holdings into
   *  children and consolidateParentClasses folds them back per target granularity. Correct
   *  for drift/trade math; use the native maps below for per-account display (issue #78). */
  currentValueByAccount: ValuesByAccount;
  /** Per-account current value in the *holdings* lens — each position pinned to its
   *  classified class, no parent→child redistribution (issue #78). Granularity matches
   *  what the user holds (a parent-level blended fund stays at the parent level), so this drives
   *  the per-account "Before" display. Per-account totals match currentValueByAccount.
   *  Each account's idle/free cash (newCash + its share of distributed freeCash) is
   *  included under CASH so the breakdown reconciles with household value (issue #83). */
  nativeValueByAccount: ValuesByAccount;
  /** The holdings-lens allocation after the recommended trades execute (issue #78) —
   *  `nativeValueByAccount` with each resolved trade applied at its holding's pinned
   *  class. Drives the per-account "After trades" display. Idle/free cash that the
   *  trades deploy is consumed from CASH so "Before" and "After" totals match;
   *  undeployed cash remains under CASH (issue #83). */
  projectedNativeValueByAccount: ValuesByAccount;
  /** Per-account dollars withdrawn to fund a planned withdrawal / RMD (issue #14).
   *  This is the cash that leaves each account — RMD plus discretionary draw — which
   *  may be met by selling or from idle cash, so it is not the same as net sells.
   *  Empty when not in drawdown mode. A transfer *out* of the account (issues #84/#87). */
  withdrawalByAccount: Record<string, number>;
  /** Per-account household free cash deposited into the account (Step 0b's freeCash
   *  distribution). A transfer *into* the account — new external money that changes
   *  the balance — as opposed to per-account `newCash`, which is in-account idle cash
   *  whose deployment is balance-neutral. The reported per-account Net is
   *  `depositByAccount − withdrawalByAccount` (issues #84/#87). Empty when no
   *  household freeCash was distributed. */
  depositByAccount: Record<string, number>;
  trades: Trade[];
  flags: Flag[];
  /** Contribution-first funding breakdown of the recommended trades.
   *  buysUsd = newCashDeployed + sellsUsd (sale proceeds are reinvested as buys). */
  contributionSummary: {
    /** New contributions deployed to underweight classes (buys not funded by sells). */
    newCashDeployed: number;
    /** Total dollars bought across all accounts. */
    buysUsd: number;
    /** Total dollars sold across all accounts. */
    sellsUsd: number;
    /** Cash raised by a net drawdown (sells in excess of buys). 0 unless a planned
     *  withdrawal or RMD is being funded (issue #14). Mirror of newCashDeployed. */
    withdrawalRaised: number;
  };
  /** Household drift from target, today and after trades (#326). The one source for
   *  every "drift" figure the UI shows, so Overview and Results cannot disagree.
   *  In the after-tax space when tax adjustment is on. See engine/driftSummary.ts. */
  driftSummary: DriftSummary;
}

/** One class's drift from target, before and after the recommended trades (#326). */
export interface ClassDrift {
  assetClass: AssetClass;
  current: number;
  target: number;
  projected: number;
  /** current − target (signed). */
  drift: number;
  /** projected − target (signed). */
  projectedDrift: number;
  /** Out of its 5/25 band today AND large enough to act on (see summarizeDrift). */
  outOfBand: boolean;
}

/** Household drift summary (#326), built by engine/driftSummary.ts. */
export interface DriftSummary {
  /** Every class carrying current, projected or target weight, in ALL_ASSET_CLASSES order. */
  classes: ClassDrift[];
  /** Largest |current − target| across `classes`. */
  maxDrift: number;
  /** Largest |projected − target| across `classes`. */
  maxProjectedDrift: number;
  /** Number of classes with `outOfBand` set. */
  outOfBandCount: number;
}

/** One thing occupying a spillover flag's preferred bucket (issue #199) — the
 *  frozen or already-claimed value that left no room for the spilled class.
 *  LOCKED_POSITION amounts come from the per-class locked value; `tickers` is a
 *  best-effort label of which holdings that is. HELD_IN_BAND is a within-tolerance
 *  class whose whole current value is frozen (CASH renders as plain "cash").
 *  PLACED_CLASS is another class the greedy fill already placed there. */
export type SpilloverOccupant =
  | { kind: 'LOCKED_ACCOUNT'; accountId: string; amountUsd: number }
  | { kind: 'LOCKED_POSITION'; assetClass: AssetClass; tickers: string[]; amountUsd: number }
  | { kind: 'HELD_IN_BAND'; assetClass: AssetClass; amountUsd: number }
  | { kind: 'PLACED_CLASS'; assetClass: AssetClass; amountUsd: number };

export type Flag =
  | { kind: 'WITHIN_TOLERANCE'; assetClass: AssetClass }
  | { kind: 'TAXABLE_SALE'; accountId: string; assetClass: AssetClass; amountUsd: number }
  | { kind: 'UNMAPPED_HOLDING'; ticker: string }
  /** preferredBucket/occupiedBy (issue #199): the higher-priority home that
   *  overflowed and what fills it, so the UI can explain *why* the class spilled.
   *  Absent when the placement ran without occupancy context or nothing but the
   *  class's own placement occupies the preferred bucket. */
  | { kind: 'PLACEMENT_SPILLOVER'; assetClass: AssetClass; bucket: PlacementTarget; amountUsd: number;
      preferredBucket?: PlacementTarget; occupiedBy?: SpilloverOccupant[] }
  | { kind: 'NO_ELIGIBLE_ACCOUNT'; assetClass: AssetClass; amountUsd: number }
  | { kind: 'EXCESS_CASH'; amountUsd: number }
  /** Emitted when tax-advantaged-first rebalancing is disabled and a taxable sale
   *  could have been reduced/avoided by redirecting it into a tax-advantaged account. */
  | { kind: 'TAXABLE_REBALANCE_AVOIDABLE'; accountId: string; assetClass: AssetClass; amountUsd: number }
  /** Emitted when an OOT class's post-trade projected weight still exceeds toleranceAbs
   *  from its target. Indicates a hard constraint (locked positions above target,
   *  no eligible account, or minTradeUsd too large) that the engine could not overcome. */
  | { kind: 'PROJECTED_OFF_TARGET'; assetClass: AssetClass; projectedWeight: number; targetWeight: number }
  /** Drawdown (#14): the additional withdrawal could not be fully funded — every
   *  withdrawal-eligible account is restricted, locked, or has hit its sellable
   *  capacity. amountUsd is the un-raisable remainder. */
  | { kind: 'WITHDRAWAL_SHORTFALL'; amountUsd: number }
  /** Blended funds (#40): a sub-class sale forced a proportional sale of a
   *  blended fund, over-selling another sub-class. The engine
   *  tried to compensate by routing a buy elsewhere; this flag fires when no
   *  eligible destination existed for the over-sold portion, so the household
   *  allocation drifts. amountUsd is the uncompensated over-sell. */
  | { kind: 'BLENDED_FUND_OVERSELL'; accountId: string; ticker: string; assetClass: AssetClass; amountUsd: number }
  /** Blended funds (#321): a held blend's weights are off 100% by more than
   *  rounding. The engine scaled them to 100% to keep its arithmetic sound, but a
   *  class may be missing from the blend, so the plan may rest on the wrong mix.
   *  weightSum is the sum as stored (1 = 100%). */
  | { kind: 'BLEND_WEIGHTS_OFF'; ticker: string; weightSum: number }
  /** Blended funds (#40): informational disclosure that the engine sold part of
   *  a blended fund this run. Composite buys (#49, Step 8.8) provide the symmetric
   *  buy mechanism, so a fund the household's buy direction still fits will be
   *  replenished on later rebalances rather than trending toward depletion. Use
   *  position-level locking if you want a specific blended-fund holding
   *  preserved unconditionally. amountUsd is the fund-level sale total. */
  | { kind: 'BLENDED_FUND_SOLD'; accountId: string; ticker: string; amountUsd: number }
  /** Blended funds (#49): informational — Step 8.8 routed a multi-class buy through
   *  a blended fund already held in the account, collapsing several per-class buys
   *  into one composite purchase. amountUsd is the fund-level buy total. */
  | { kind: 'BLENDED_FUND_BOUGHT'; accountId: string; ticker: string; amountUsd: number }
  /** Tax adjustment (#7): a taxable-account position is missing costBasis while
   *  tax-adjusted allocation is enabled. The engine fell back to B = V (no
   *  haircut, conservative) for this position. Filling in basis will produce a
   *  more accurate after-tax view and may shift the recommended trades. */
  | { kind: 'MISSING_COST_BASIS'; accountId: string; ticker: string }
  /** Wash sale (#5): the engine recommends selling an asset class in a taxable
   *  account while buying the same class in another account in the same run.
   *  If the taxable sale realizes a loss, the IRS wash-sale rule disallows it
   *  (applies across IRA/401k and spouse accounts too). Emitted conservatively:
   *  suppressed only when cost basis is known for the sold class and the sale is
   *  a gain (no loss to disallow); kept when basis is missing/implausible. One
   *  flag per taxable-account × class × buy-account triple. */
  | { kind: 'WASH_SALE_RISK'; taxableAccountId: string; assetClass: AssetClass; buyAccountId: string }
  /** 529 rebalance limit (#6): one or more trades touch a 529 account. The IRS
   *  allows only two investment-direction changes per 529 account per calendar year.
   *  accountIds lists the affected 529 accounts. */
  | { kind: 'FIVE_TWENTY_NINE_REBALANCE_LIMIT'; accountIds: string[] }
  /** End-of-run self-check failed (#297) — the plan breaks an engine invariant
   *  and should not be executed. ACCOUNT_NET: an account's trades don't net to
   *  its cash flow (Principle 3). DRIFT_WORSE: the trades leave the household
   *  further from target than it is now. Blocking in the Results panel. */
  | { kind: 'ENGINE_CHECK_FAILED'; check: 'ACCOUNT_NET'; accountId: string; expectedNetUsd: number; actualNetUsd: number }
  | { kind: 'ENGINE_CHECK_FAILED'; check: 'DRIFT_WORSE'; currentDrift: number; projectedDrift: number };
