import { z } from 'zod';
import type { AssetClass, Position, Account, Strategy, FundDecomposition } from '../engine/types.js';
import { ALL_ASSET_CLASSES } from '../engine/types.js';
import { CLASS_HIERARCHY, splitMixedParentTargets, normalizeDecompositions } from '../engine/hierarchy.js';
import { DEFAULT_PLACEMENT, MAX_PLACEMENT_CHOICES } from '../engine/strategy.js';

const ACCOUNT_TYPES = [
  'TAXABLE', 'TRADITIONAL_IRA', 'ROTH_IRA', 'FOUR_OH_ONE_K',
  'FIVE_TWENTY_NINE', 'HSA', 'OTHER',
] as const;

// Placement targets a strategy may express (issue #89). Beyond the three coarse
// tax-treatment buckets, a preference may name an intermediate bucket (TAX_DEFERRED /
// TAX_FREE) or a specific account type. Mirrors the PlacementTarget union in engine/types.
const PLACEMENT_TARGETS = [
  'TAXABLE', 'TAX_ADVANTAGED', 'EDUCATION', 'TAX_DEFERRED', 'TAX_FREE',
  'TRADITIONAL_IRA', 'ROTH_IRA', 'FOUR_OH_ONE_K', 'FIVE_TWENTY_NINE', 'HSA', 'OTHER',
] as const;

// Derived from the engine's ALL_ASSET_CLASSES source of truth (issue #127) so the
// z.enum member list never drifts from the AssetClass union. The cast supplies the
// non-empty tuple shape z.enum requires; the array is `as const` at its definition.
const ASSET_CLASSES = ALL_ASSET_CLASSES as unknown as [AssetClass, ...AssetClass[]];

// Classes whose target weight is required in a strategy (no default). Every other
// class defaults to 0 when omitted. This preserves the exact per-field constraints the
// hand-written targetsSchema encoded before #127 (US_TOTAL_MARKET, DEVELOPED_INTL,
// EMERGING_INTL, FIXED_INCOME, ALTERNATIVES, CASH were required; the rest .default(0)).
const REQUIRED_TARGET_CLASSES = new Set<AssetClass>([
  'US_TOTAL_MARKET', 'DEVELOPED_INTL', 'EMERGING_INTL', 'FIXED_INCOME', 'ALTERNATIVES', 'CASH',
]);

export const positionSchema = z.object({
  accountId: z.string().min(1),
  ticker: z.string().min(1),
  description: z.string().optional(),
  marketValue: z.number().nonnegative(),
  price: z.number().positive().optional(),
  locked: z.boolean().optional(),
  edited: z.boolean().optional(),
  // Aggregate cost basis, in dollars. Only meaningful for positions in TAXABLE
  // accounts (see Position docstring in engine/types.ts).
  costBasis: z.number().nonnegative().optional(),
  // Epoch ms when this position was last created/confirmed by an import or hand-edited
  // (issue #212). Optional — absent on legacy saves; no migration backfill needed.
  lastUpdatedAt: z.number().optional(),
  // Epoch ms (device clock) of the hand edit to a linked account's rows (#387). Display-only.
  editedAt: z.number().optional(),
});

export const accountSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  institution: z.string().min(1),
  type: z.enum(ACCOUNT_TYPES),
  newCash: z.number().nonnegative().optional(),
  availableTickers: z.array(z.string().min(1)).optional(),
  allowedAssetClasses: z.array(z.enum(ASSET_CLASSES)).optional(),
  concentrateClasses: z.array(z.enum(ASSET_CLASSES)).optional(),
  locked: z.boolean().optional(),
  acceptsDeposits: z.boolean().optional(),
  depositLimitUsd: z.number().nonnegative().optional(),
  acceptsWithdrawals: z.boolean().optional(),
  withdrawalPriority: z.number().nonnegative().optional(),
  rmdDueUsd: z.number().nonnegative().optional(),
  // Owner labels for a manual account (spec-account-linking §4.4, households R3.3):
  // ids into AppState.people. Several ids means joint. Display and filtering only;
  // the engine never reads it. Linked accounts carry their labels on
  // account_assignments instead.
  ownerPersonIds: z.array(z.string()).optional(),
});

// Per-class target-weight schema, derived from ALL_ASSET_CLASSES (issue #127). Each
// class is a 0..1 weight; the six REQUIRED_TARGET_CLASSES must be present, every other
// class defaults to 0 when omitted — exactly the constraints the hand-written object
// encoded before #127. The generic sum-refine (±0.001) below replaces the fully
// spelled-out sum expression while preserving its tolerance precisely.
//
// The `as` cast restores the precise per-key shape that Object.fromEntries erases: the
// output type is Record<AssetClass, number> (defaults fill every optional key), so the
// inferred strategy still flows soundly into the engine's Strategy.targets (issue #113).
const targetShape = Object.fromEntries(
  ALL_ASSET_CLASSES.map(ac => {
    const base = z.number().min(0).max(1);
    return [ac, REQUIRED_TARGET_CLASSES.has(ac) ? base : base.optional().default(0)];
  }),
) as unknown as Record<AssetClass, z.ZodType<number, z.ZodTypeDef, number | undefined>>;

/**
 * The one tolerance on the target-weight sum (a fraction: 0.001 = 0.1 percentage
 * points). The Strategy screen and this schema both use it, so a total the screen
 * accepts can never be rejected on reload (#325).
 */
export const TARGET_SUM_TOLERANCE = 0.001;

/** True when a fractional weight total is within TARGET_SUM_TOLERANCE of 1. The
 *  epsilon absorbs floating point: |0.999 - 1| is a hair over 0.001. */
export function targetSumOk(total: number): boolean {
  return Math.abs(total - 1.0) <= TARGET_SUM_TOLERANCE + 1e-9;
}

const targetsSchema = z.object(targetShape).refine(
  t => targetSumOk(ALL_ASSET_CLASSES.reduce((s, ac) => s + ((t as Record<AssetClass, number>)[ac] ?? 0), 0)),
  { message: 'Target weights must sum to 1.0 (±0.001)' },
);

// Migration: upgrades old saves when new asset classes are added.
//   1. Targets: for each parent class in CLASS_HIERARCHY, if the parent has a
//      non-trivial target (> 0.001) and all children sum to < 0.001, split the
//      parent target into children using defaultWeights.
//      Condition guards against re-splitting saves that already have child targets.
//   2. Placement: any asset class missing from placement gets a default entry,
//      so StrategyPanel never sees an undefined bucket array.
const migrateStrategyTargets = (raw: unknown): unknown => {
  if (typeof raw !== 'object' || raw === null) return raw;
  let r = raw as Record<string, unknown>;

  // 1. Targets migration — generic over all parent classes.
  //    Only *synthetic* parents (migrateSplit: true, e.g. US_TOTAL_MARKET) auto-split
  //    a parent-level target into children on load. Parents that are legitimately held
  //    at the parent level (FIXED_INCOME, DEVELOPED_INTL, ALTERNATIVES) are preserved
  //    as-is; their children surface only via the visibility rule or an explicit split
  //    in the Strategy panel, so simple portfolios aren't force-subdivided on upgrade.
  const targets = r['targets'];
  if (typeof targets === 'object' && targets !== null) {
    let t = targets as Record<string, number>;
    for (const [parent, group] of Object.entries(CLASS_HIERARCHY)) {
      if (!group.migrateSplit) continue;
      const parentVal = t[parent] ?? 0;
      const childSum = group.children.reduce((s, c) => s + (t[c] ?? 0), 0);
      if (parentVal > 0.001 && childSum < 0.001) {
        const { children, defaultWeights } = group;
        const splits: Record<string, number> = {};
        let allocated = 0;
        for (let i = 0; i < children.length - 1; i++) {
          const w = defaultWeights[children[i]] ?? 0;
          splits[children[i]] = Math.round(parentVal * w * 1000) / 1000;
          allocated += splits[children[i]];
        }
        // Last child absorbs rounding remainder so total stays exact.
        splits[children[children.length - 1]] = Math.round((parentVal - allocated) * 1000) / 1000;
        t = { ...t, [parent]: 0, ...splits };
      }
    }
    // A target on both a parent and one of its children never converges (#320):
    // move the parent's share into its children, as the Strategy panel's expand does.
    t = splitMixedParentTargets(t);
    r = { ...r, targets: t };
  }

  // 2. Placement migration: fill in defaults for any missing asset class. The defaults
  //    are the engine's DEFAULT_PLACEMENT (issues #89, #119, #127), the same object
  //    DEFAULT_STRATEGY.placement uses, so the two can never drift apart. They only
  //    backfill classes a saved strategy never specified; existing choices are kept.
  const placement = r['placement'];
  if (typeof placement === 'object' && placement !== null) {
    r = { ...r, placement: { ...DEFAULT_PLACEMENT, ...(placement as Record<string, unknown>) } };
    // A class lists at most two choices (#419). Older saves could carry a third
    // (the old equity defaults ended in TAXABLE); it is dropped on load. What the
    // two choices can't hold goes to any account with room, as the engine always did.
    const merged = r['placement'] as Record<string, unknown>;
    r = {
      ...r,
      placement: Object.fromEntries(Object.entries(merged).map(
        ([ac, list]) => [ac, Array.isArray(list) ? list.slice(0, MAX_PLACEMENT_CHOICES) : list],
      )),
    };
  }

  return r;
};

export const strategySchema = z.preprocess(migrateStrategyTargets, z.object({
  targets: targetsSchema,
  // An empty bucket array means "no preference" — the engine places the class
  // wherever capacity is largest. A missing entry is backfilled by the migration.
  // A placement target is a tier/bucket/account-type enum value, or an `account:<id>`
  // leaf naming a specific account (issue #89 Phase 2).
  placement: z.record(
    z.string(),
    z.array(z.union([z.enum(PLACEMENT_TARGETS), z.string().startsWith('account:')])),
  ),
  toleranceAbs: z.number().min(0).max(1),
  // The next four may be missing from older saves. Each default is the value a
  // missing field has always meant (DEFAULT_STRATEGY's value), so a parsed strategy
  // is always complete and the engine and UI read these without fallbacks (#341).
  // Changing one changes what every old save loads as.
  toleranceRel: z.number().min(0).max(1).optional().default(0.25),
  // Target band as a fraction of the trigger tolerance (issue #42). (0, 1]. 0 is
  // excluded — it would demand exact targets, defeating trade-count minimization.
  rebalanceTargetFraction: z.number().gt(0).max(1).optional().default(0.5),
  minTradeUsd:  z.number().nonnegative(),
  preferTaxAdvantagedRebalance: z.boolean().optional().default(true),
  // Composite buys of held blended funds (issue #49).
  preferCompositeBuys: z.boolean().optional().default(true),
  taxAdjustment: z.object({
    enabled: z.boolean(),
    effectiveRateAtRetirement: z.number().min(0).max(1),
    marginalRateLTCG:          z.number().min(0).max(1),
  }).optional(),
}));

const portfolioSchema = z.object({
  accounts:  z.array(accountSchema),
  positions: z.array(positionSchema),
});

// Convenience parse functions — throw ZodError on invalid input.
export function parsePosition(raw: unknown): Position {
  return positionSchema.parse(raw) as Position;
}
export function parseAccount(raw: unknown): Account {
  return accountSchema.parse(raw) as Account;
}
export function parseStrategy(raw: unknown): Strategy {
  return strategySchema.parse(raw) as Strategy;
}
export function parsePortfolio(raw: unknown): { accounts: Account[]; positions: Position[] } {
  const r = portfolioSchema.parse(raw);
  return { accounts: r.accounts as Account[], positions: r.positions as Position[] };
}

// A single fund's asset-class breakdown: { US_LARGE_CAP: 0.54, FIXED_INCOME: 0.09, … }
const fundDecompositionSchema = z.record(
  z.enum(ASSET_CLASSES),
  z.number().min(0).max(1),
);

// The full decompositions map stored in AppState: ticker → FundDecomposition.
// Weights within rounding of 100% are normalized to sum to 1 on parse (#321), so an
// older save whose weights summed to 0.995 loads cleanly; a fund with no positive
// weight is dropped. A fund off by more than rounding is kept exactly as stored:
// the Classify tab shows the error and offers the fix, and the engine flags it.
const decompositionsSchema = z.record(z.string(), fundDecompositionSchema).transform(
  d => normalizeDecompositions(d as Record<string, FundDecomposition>, true),
);

// Next-rebalance reminder. All fields optional so old saves remain valid.
//   - nextDueAt: unix ms — the date the user picked for their next rebalance.
//   - intervalMonths: when present, "Mark as rebalanced" advances nextDueAt by
//     this many months from today. Absent = one-shot reminder.
//   - lastRebalancedAt: unix ms when the user last clicked "Mark as rebalanced".
const reminderSchema = z.object({
  nextDueAt:        z.number().int().positive().optional(),
  intervalMonths:   z.number().int().min(1).max(120).optional(),
  lastRebalancedAt: z.number().int().positive().optional(),
});

export type Reminder = z.infer<typeof reminderSchema>;

// A person an account can be labelled with ("Alex", "Sam"). Never an access control.
const personSchema = z.object({
  id:   z.string(),
  name: z.string(),
});
export type Person = z.infer<typeof personSchema>;

const linkedPositionOverrideSchema = z.object({ locked: z.boolean() });
export type LinkedPositionOverride = z.infer<typeof linkedPositionOverrideSchema>;

// Full persisted app state — used for localStorage and JSON file export/import.
export const appStateSchema = z.object({
  version:        z.literal(1),
  accounts:       z.array(accountSchema),
  positions:      z.array(positionSchema),
  strategy:       strategySchema,
  tickerOverrides: z.record(z.string(), z.enum(ASSET_CLASSES)),
  decompositions: decompositionsSchema.optional().default({}),
  freeCash:       z.number().nonnegative().optional().default(0),
  plannedWithdrawal: z.number().nonnegative().optional().default(0),
  reminder:       reminderSchema.optional().default({}),
  // Per-position overrides for linked (synced) accounts, whose positions are not in
  // `positions` (spec-account-linking §4.4). Key: `${accountId}:${tickerOrSecKey}`,
  // where a ticker-less holding uses `SEC:<security_id>`. Applied by composePositions.
  linkedPositionOverrides: z.record(z.string(), linkedPositionOverrideSchema).optional().default({}),
  // Linked accounts: false turns off automatic syncs (on open, and the daily job).
  // Absent means on.
  linking:        z.object({ autoSync: z.boolean() }).optional(),
  // Guest mode's list of people for owner labels (households R9). Signed-in mode
  // uses household_people instead. Optional so older saves still parse.
  people:         z.array(personSchema).optional().default([]),
});

// The persisted shape, with `strategy` expressed as the engine's Strategy type.
// The Zod-inferred strategy is structurally looser (placement is a plain string
// record), but the migration in strategySchema backfills every asset class from
// DEFAULT_PLACEMENT and targetsSchema defaults every weight, so a parsed object
// always satisfies the engine type at runtime. The cast in parseAppState (and
// the safeParse call sites in store.ts) is where that guarantee is asserted.
export type AppState = Omit<z.infer<typeof appStateSchema>, 'strategy'> & { strategy: Strategy };

export function parseAppState(raw: unknown): AppState {
  return appStateSchema.parse(raw) as AppState;
}

// Safe variants — return { ok, data } | { ok, error } without throwing.
export function safeParseStrategy(raw: unknown):
  | { ok: true; data: Strategy }
  | { ok: false; error: string } {
  const r = strategySchema.safeParse(raw);
  return r.success ? { ok: true, data: r.data as Strategy } : { ok: false, error: r.error.message };
}
