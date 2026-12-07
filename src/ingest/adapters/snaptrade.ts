// src/ingest/adapters/snaptrade.ts — SnapTrade normalization (spec-account-linking §6.1).
//
// Pure: no network, no SDK, no React, no Supabase. The server (`api/`, M5) fetches
// each account's positions (`getAllAccountPositions`) and balances
// (`getUserAccountBalance`), bundles them as SnapTradeAccountData, and calls
// normalizeSnapTrade to get rows for the `brokerage_logins`, `linked_accounts` and
// `holdings` tables (§4.2).
//
// The input types below are a *minimal local* description of the SnapTrade responses
// (only the fields used), so `src/` never depends on the SnapTrade SDK. Real responses
// carry extra fields and unexpected nulls; every field is read defensively.
//
// Error strings carry only IDs, kinds and reasons — never amounts, names, account
// numbers or descriptions — so they are safe to put in `sync_runs` or a log (D21/D22).

import { positionSchema } from '../schema.js';

// ─── Input: minimal SnapTrade shapes ─────────────────────────────────────────

/** A currency as SnapTrade may send it: a code, or an object carrying one. */
export type SnapTradeCurrency = string | { code?: string | null } | null | undefined;

/** A decimal string as SnapTrade sends it ("161.803"); numbers are accepted too. */
export type SnapTradeDecimal = string | number | null | undefined;

export interface SnapTradeInstrument {
  /** stock, etf, mutualfund, cef, adr, preferred_stock, bond, other, cash, option, … */
  kind?: string | null;
  id?: string | null;
  symbol?: string | null;
  raw_symbol?: string | null;
  description?: string | null;
  /** Currency code; present on `kind: cash` instruments. */
  code?: string | null;
  /** The security's listing currency. The SDK types it as a code; an object
   *  carrying `code` is read too (#316). */
  currency?: SnapTradeCurrency;
  figi_instrument?: { figi_code?: string | null } | null;
}

export interface SnapTradePosition {
  instrument?: SnapTradeInstrument | null;
  units?: SnapTradeDecimal;
  price?: SnapTradeDecimal;
  /** Per share, not the position's total (checked on real accounts, #286). */
  cost_basis?: SnapTradeDecimal;
  /** ISO-4217 code for `price` and `cost_basis`. The SDK types it as a code; an
   *  object carrying `code` is read too (#316). */
  currency?: SnapTradeCurrency;
  /** True: also counted in cash balance or buying power (money-market funds: in cash). */
  cash_equivalent?: boolean | null;
}

/** `getAllAccountPositions` response. */
export interface SnapTradePositionsResponse {
  results?: SnapTradePosition[] | null;
  data_freshness?: { as_of?: string | null } | null;
}

/** One entry of the `getUserAccountBalance` response. */
export interface SnapTradeBalance {
  currency?: { code?: string | null } | string | null;
  cash?: SnapTradeDecimal;
}

export interface SnapTradeAccount {
  id: string;
  /** The brokerage authorization (connection) this account belongs to. */
  brokerage_authorization?: string | null;
  name?: string | null;
  number?: string | null;
  institution_name?: string | null;
  raw_type?: string | null;
  /** open, closed, archived; can be null in real responses. */
  status?: string | null;
  /** A practice account: not real money. */
  is_paper?: boolean | null;
  /** INVESTMENT, DEPOSIT, LOC (a line of credit), ANNUITY. */
  account_category?: string | null;
  sync_status?: {
    holdings?: {
      last_successful_sync?: string | null;
      /** False until SnapTrade has read the account once. */
      initial_sync_completed?: boolean | null;
      /** True when SnapTrade can't read the holdings: empty replies don't mean empty. */
      holdings_unavailable?: boolean | null;
    } | null;
  } | null;
}

/** The connection (brokerage authorization) an account belongs to, when the caller has it. */
export interface SnapTradeConnection {
  id?: string | null;
  disabled?: boolean | null;
  brokerage?: { name?: string | null; display_name?: string | null } | null;
}

/**
 * One account plus its positions and balances responses. `positions` / `balances`
 * are null or undefined when the call failed or wasn't made.
 */
export interface SnapTradeAccountData {
  account: SnapTradeAccount;
  connection?: SnapTradeConnection | null;
  positions?: SnapTradePositionsResponse | null;
  balances?: SnapTradeBalance[] | null;
  /** When the server fetched this data (ISO). Caps a timestamp ahead of our clock; never used as `as_of`. */
  fetchedAt?: string | null;
}

// ─── Output: rows for the §4.2 tables ────────────────────────────────────────
// Columns the server fills itself (`user_id`, `created_at`) are not produced here.

export type BrokerageLoginStatus = 'ok' | 'needs_reauth' | 'error';

/** `brokerage_logins` row, minus server-filled `user_id` / `created_at`. */
export interface BrokerageLoginRow {
  id: string;
  institution: string;
  status: BrokerageLoginStatus;
}

/** `linked_accounts` row, minus server-filled `user_id`. */
export interface LinkedAccountRow {
  id: string;
  login_id: string;
  institution: string;
  name: string | null;
  account_type: string | null;
  mask: string | null;
  /**
   * The holdings timestamp, or null when this account's holdings could not be
   * normalized (positions or balances missing, something unreadable in them, no
   * usable timestamp). A caller must
   * not replace stored holdings for an account whose `last_synced_at` is null.
   */
  last_synced_at: string | null;
}

/** `holdings` row. Price is deliberately not stored (§4.2, §11 Q6). */
export interface HoldingRow {
  linked_account_id: string;
  /** `instrument.id`, or `CASH:<currency>` for cash. */
  security_id: string;
  /** `instrument.symbol`; `CASH:<currency>` for cash; null when the holding has no ticker. */
  ticker: string | null;
  figi: string | null;
  kind: string;
  /** SnapTrade has no CUSIP; always null here (kept for a Plaid adapter, D20). */
  cusip: string | null;
  description: string | null;
  units: number | null;
  market_value: number;
  cost_basis: number | null;
  as_of: string;
}

export interface SnapTradeNormalized {
  logins: BrokerageLoginRow[];
  accounts: LinkedAccountRow[];
  holdings: HoldingRow[];
  errors: string[];
  /** Accounts whose holdings are not the whole picture: something in them isn't
   *  supported and was left out, or SnapTrade reports the account closed. */
  incomplete: string[];
  /** Accounts ignored entirely: practice accounts and lines of credit. */
  excluded: string[];
}

// ─── Kinds ───────────────────────────────────────────────────────────────────

export const SUPPORTED_KINDS: ReadonlySet<string> = new Set([
  'stock', 'etf', 'mutualfund', 'cef', 'adr', 'preferred_stock', 'bond', 'other',
]);
/** Explicitly unsupported in v1 (§6.1). Any kind in neither set is also rejected. */
export const UNSUPPORTED_KINDS: ReadonlySet<string> = new Set([
  'option', 'future', 'future_option', 'cfd', 'tokenized_asset',
]);

/** The synthetic security id / ticker for a currency's cash balance. */
export function cashKey(currency: string): string {
  return `CASH:${currency.trim().toUpperCase()}`;
}

/** The composition key for a holding with no ticker (§4.2). */
export function secKey(securityId: string): string {
  return `SEC:${securityId}`;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const DECIMAL_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** Parse a SnapTrade decimal. null/undefined → null; anything unparseable → NaN. */
export function parseDecimal(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v !== 'string') return NaN;
  const t = v.trim();
  if (!DECIMAL_RE.test(t)) return NaN;
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}

function str(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t;
}

const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const HAS_ZONE_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A SnapTrade timestamp as ISO UTC, or null when unusable. Up to a day ahead of
 *  our clock is capped to it; further ahead is unusable. */
function usableTime(v: string | null, now: number): string | null {
  if (v === null || !TIMESTAMP_RE.test(v)) return null;
  const t = Date.parse(HAS_ZONE_RE.test(v) ? v : `${v}Z`);
  if (Number.isNaN(t) || t > now + DAY_MS) return null;
  return new Date(Math.min(t, now)).toISOString();
}

function maskOf(number: unknown): string | null {
  const n = str(number);
  if (n === null) return null;
  const compact = n.replace(/\s+/g, '');
  return compact.length === 0 ? null : compact.slice(-4);
}

function balanceCurrency(b: SnapTradeBalance): string | null {
  const c = b.currency;
  if (typeof c === 'string') return str(c);
  if (c && typeof c === 'object') return str(c.code);
  return null;
}

/** Validate a holding the way composition will see it (rows failing positionSchema go to errors). */
function failsPositionSchema(h: HoldingRow): boolean {
  return !positionSchema.safeParse({
    accountId: h.linked_account_id,
    ticker: h.ticker ?? secKey(h.security_id),
    marketValue: h.market_value,
    ...(h.cost_basis !== null ? { costBasis: h.cost_basis } : {}),
  }).success;
}

/** Sum two holdings of the same security in one account (lots or repeated rows). */
function combine(a: HoldingRow, b: HoldingRow): HoldingRow {
  return {
    ...a,
    units: a.units !== null && b.units !== null ? a.units + b.units : null,
    market_value: a.market_value + b.market_value,
    // An aggregate is only meaningful when every part has one.
    cost_basis: a.cost_basis !== null && b.cost_basis !== null ? a.cost_basis + b.cost_basis : null,
    description: a.description ?? b.description,
    figi: a.figi ?? b.figi,
  };
}

/** A currency field that is present but can't be read: never taken for dollars. */
const UNREADABLE = Symbol('unreadable currency');
type Currency = string | null | typeof UNREADABLE;

/** A currency code, null when absent (null, undefined, blank), UNREADABLE when present
 *  in some other form: an object without a usable `code`, a number, … */
function currencyCode(v: unknown): Currency {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return str(v);
  if (typeof v === 'object' && !Array.isArray(v)) return str((v as { code?: unknown }).code) ?? UNREADABLE;
  return UNREADABLE;
}

/**
 * A position's currency, or its security's listing currency when blank (#316).
 * Absent from both is taken as dollars, a deliberate choice: the SDK marks both
 * fields optional, and treating a blank as unreadable would stop every such account
 * from syncing. Present but unreadable on either is UNREADABLE, so the account is not
 * read (it keeps its last holdings) rather than counted in dollars.
 */
function positionCurrency(p: SnapTradePosition): Currency {
  const own = currencyCode(p?.currency);
  if (own !== null) return own;
  return currencyCode(p?.instrument?.currency);
}

/**
 * What is left of a dollar cash balance once money-market funds SnapTrade also
 * counts in it are taken out; the funds stay as positions. SnapTrade flags them
 * `cash_equivalent`. Unflagged $1 funds count too when they match the cash to the
 * cent. `unclear` when the cash may still include something it can't be matched to:
 * - it covers only part of the flagged funds;
 * - it is large enough to include an unflagged $1 fund, without matching;
 * - a flagged position isn't a fund, so it may count only towards buying power.
 */
function cashBeyondFunds(cash: number, results: SnapTradePosition[]): { cash: number; unclear: boolean } {
  let flagged = 0;
  let flaggedOther = false;
  const unflagged: number[] = [];
  for (const p of results) {
    const kind = str(p?.instrument?.kind)?.toLowerCase();
    const ccy = p ? positionCurrency(p) : null;
    if (kind === 'cash' || ccy === UNREADABLE || (ccy !== null && ccy.toUpperCase() !== 'USD')) continue;
    const units = parseDecimal(p?.units);
    const price = parseDecimal(p?.price);
    const value = (units ?? NaN) * (price ?? NaN);
    if (!(value > 0)) continue;
    if (p.cash_equivalent === true) {
      if (kind === 'mutualfund') flagged += value;
      else flaggedOther = true;
    } else if (p.cash_equivalent !== false && kind === 'mutualfund' && price === 1) unflagged.push(value);
  }
  if (cash <= 0) return { cash, unclear: false };
  let left = cash;
  if (flagged > 0) {
    left = cash - flagged;
    if (left < -Math.max(1, flagged * 0.001)) return { cash, unclear: true };
    // Rounding: funds and cash are priced separately.
    if (left < 0.005) left = 0;
  }
  let unclear = flaggedOther && left > 0;
  if (unflagged.length > 0 && left > 0) {
    const total = unflagged.reduce((a, b) => a + b, 0);
    if (Math.abs(left - total) < 0.005) left = 0;
    else {
      const smallest = Math.min(...unflagged);
      if (left >= smallest - Math.max(1, smallest * 0.001)) unclear = true; // same rounding
    }
  }
  return { cash: left, unclear };
}

// ─── Normalization ───────────────────────────────────────────────────────────

/**
 * Normalize SnapTrade accounts into `brokerage_logins`, `linked_accounts` and
 * `holdings` rows (§6.1).
 *
 * - Securities come from `positions.results[]`, filtered by `instrument.kind`.
 * - Something unsupported (other kinds, short positions, margin debt, other
 *   currencies) goes to `errors` and the account to `incomplete`; the rest of the
 *   account is still returned.
 * - Something unreadable (a missing or unparseable quantity, price or cash amount)
 *   makes the whole account unread: dropping one position would look like a sale.
 *   An unreadable cost basis is only dropped, since values don't depend on it.
 * - Cash comes from the balances response, one `CASH:<currency>` holding per
 *   currency with non-zero cash, less any money-market funds it also counts. A
 *   `kind: cash` position is used only for a currency the balances response doesn't
 *   report, so cash is never counted twice.
 * - An account whose positions or balances response is missing, whose holdings
 *   SnapTrade says it can't read or hasn't read yet, or that has no usable
 *   timestamp, gets its `linked_accounts` row (with `last_synced_at: null`)
 *   but no holdings, and an error, so a partial sync never looks like an emptied account.
 */
export function normalizeSnapTrade(accounts: SnapTradeAccountData[]): SnapTradeNormalized {
  const logins = new Map<string, BrokerageLoginRow>();
  const outAccounts: LinkedAccountRow[] = [];
  const holdings: HoldingRow[] = [];
  const errors: string[] = [];
  const incomplete: string[] = [];
  const excluded: string[] = [];
  const seenAccounts = new Set<string>();

  for (const data of accounts ?? []) {
    const acct = data?.account;
    const accountId = str(acct?.id);
    if (!acct || accountId === null) {
      errors.push('account: missing id; skipped');
      continue;
    }
    if (seenAccounts.has(accountId)) {
      errors.push(`account ${accountId}: duplicate in input; skipped`);
      continue;
    }
    seenAccounts.add(accountId);

    if (acct.is_paper === true || acct.account_category === 'LOC') {
      excluded.push(accountId);
      continue;
    }

    const loginId = str(acct.brokerage_authorization) ?? str(data.connection?.id);
    if (loginId === null) {
      errors.push(`account ${accountId}: no brokerage_authorization; skipped`);
      continue;
    }

    const conn = data.connection ?? null;
    const brokerageName = str(conn?.brokerage?.display_name) ?? str(conn?.brokerage?.name);
    const institution = str(acct.institution_name) ?? brokerageName ?? 'Unknown';

    if (!logins.has(loginId)) {
      logins.set(loginId, {
        id: loginId,
        institution: brokerageName ?? institution,
        status: conn?.disabled === true ? 'needs_reauth' : 'ok',
      });
    }

    const accountRow: LinkedAccountRow = {
      id: accountId,
      login_id: loginId,
      institution,
      name: str(acct.name),
      account_type: str(acct.raw_type),
      mask: maskOf(acct.number),
      last_synced_at: null,
    };
    outAccounts.push(accountRow);

    const holdingsStatus = acct.sync_status?.holdings;
    if (holdingsStatus?.holdings_unavailable === true) {
      errors.push(`account ${accountId}: holdings unavailable at SnapTrade; holdings not updated`);
      continue;
    }
    if (holdingsStatus?.initial_sync_completed === false) {
      errors.push(`account ${accountId}: first sync not finished at SnapTrade; holdings not updated`);
      continue;
    }

    const positions = data.positions;
    const balances = data.balances;
    if (!positions || typeof positions !== 'object' || !Array.isArray(positions.results)) {
      errors.push(`account ${accountId}: positions unavailable; holdings not updated`);
      continue;
    }
    if (!Array.isArray(balances)) {
      errors.push(`account ${accountId}: balances unavailable; holdings not updated`);
      continue;
    }

    const asOfCandidates = [
      str(positions.data_freshness?.as_of),
      str(acct.sync_status?.holdings?.last_successful_sync),
    ];
    const fetched = Date.parse(data.fetchedAt ?? '');
    const now = Number.isNaN(fetched) ? Infinity : fetched;
    const asOf = asOfCandidates.map(v => usableTime(v, now)).find(v => v !== null) ?? null;
    if (asOf === null) {
      errors.push(`account ${accountId}: no holdings timestamp; holdings not updated`);
      continue;
    }

    let partial = acct.status === 'closed' || acct.status === 'archived';
    let unreadable = false;
    /** Something Drift doesn't support: left out. */
    const skip = (message: string) => { errors.push(message); partial = true; };
    /** Something that should be readable and isn't. */
    const unread = (message: string) => { errors.push(message); unreadable = true; };
    const isUsd = (ccy: string) => ccy.toUpperCase() === 'USD';

    const byId = new Map<string, HoldingRow>();
    const add = (h: HoldingRow) => {
      const prev = byId.get(h.security_id);
      byId.set(h.security_id, prev ? combine(prev, h) : h);
    };

    // Cash from balances.
    const cashFromBalances = new Set<string>();
    let usdCash = 0;
    let usdDebt = false;
    /** A blank dollar balance; a `kind: cash` position may still give the amount. */
    let usdBlank: string | null = null;
    for (const b of balances) {
      const ccy = b && typeof b === 'object' ? balanceCurrency(b) : null;
      const cash = b && typeof b === 'object' ? parseDecimal(b.cash) : null;
      if (cash === null) {
        // Blank dollars (or an unknown currency) would look like spent cash.
        const message = `account ${accountId}: ${ccy === null ? 'balance' : cashKey(ccy)} blank`;
        if (ccy === null) unread(message);
        else if (isUsd(ccy)) usdBlank = message;
        else skip(`${message}; skipped`);
        continue;
      }
      if (ccy === null) {
        unread(`account ${accountId}: balance with no currency`);
        continue;
      }
      if (Number.isNaN(cash)) {
        unread(`account ${accountId}: ${cashKey(ccy)} cash unparseable`);
        continue;
      }
      cashFromBalances.add(cashKey(ccy));
      if (cash === 0) continue;
      if (!isUsd(ccy)) {
        skip(`account ${accountId}: ${cashKey(ccy)} is not in dollars; skipped`);
        continue;
      }
      usdCash += cash;
      if (cash < 0) usdDebt = true;
    }

    /** Stores the account's dollar cash. `documented`: from the balances response,
     *  which SnapTrade says includes money-market funds. */
    const addUsdCash = (cash: number, documented: boolean, debt: boolean) => {
      const key = cashKey('USD');
      const beyond = cashBeyondFunds(cash, positions.results ?? []);
      if (beyond.unclear || (!documented && beyond.cash !== cash)) {
        skip(`account ${accountId}: ${key} may include part of another position`);
      }
      // A negative total is reported below.
      if (debt && cash >= 0) skip(`account ${accountId}: ${key} includes a negative balance`);
      if (beyond.cash === 0) return;
      const row: HoldingRow = {
        linked_account_id: accountId, security_id: key, ticker: key,
        figi: null, kind: 'cash', cusip: null, description: null,
        units: beyond.cash, market_value: beyond.cash, cost_basis: null, as_of: asOf,
      };
      if (failsPositionSchema(row)) skip(`account ${accountId}: ${key} cash is negative; skipped`);
      else add(row);
    };
    addUsdCash(usdCash, true, usdDebt);

    let usdCashPositions = 0;
    let usdCashPositionSeen = false;
    let usdCashPositionDebt = false;
    positions.results.forEach((p, i) => {
      const where = `account ${accountId}: position ${i}`;
      const inst = p?.instrument ?? null;
      const kind = str(inst?.kind)?.toLowerCase() ?? null;

      if (kind === 'cash') {
        const ccy = str(inst?.code) ?? currencyCode(p?.currency);
        if (ccy === UNREADABLE) { unread(`${where}: cash currency unreadable`); return; }
        if (ccy === null) { unread(`${where}: cash with no currency`); return; }
        if (cashFromBalances.has(cashKey(ccy))) return; // balances already reported it
        const units = parseDecimal(p?.units);
        const price = parseDecimal(p?.price);
        if (units === null || Number.isNaN(units) || (price !== null && Number.isNaN(price))) {
          unread(`${where}: ${cashKey(ccy)} amount unparseable`);
          return;
        }
        const value = units * (price ?? 1);
        if (isUsd(ccy)) usdCashPositionSeen = true;
        if (value === 0) return;
        if (!isUsd(ccy)) { skip(`${where}: ${cashKey(ccy)} is not in dollars; skipped`); return; }
        usdCashPositions += value;
        if (value < 0) usdCashPositionDebt = true;
        return;
      }

      const securityId = str(inst?.id);
      const label = securityId !== null ? `${where} (${securityId})` : where;
      if (kind === null) { unread(`${label}: no instrument kind`); return; }
      if (!SUPPORTED_KINDS.has(kind)) {
        const why = UNSUPPORTED_KINDS.has(kind) ? `unsupported kind "${kind}"`
          : `unknown kind "${kind}"`;
        skip(`${label}: ${why}; skipped`);
        return;
      }
      if (securityId === null) { unread(`${where}: no instrument id`); return; }

      const units = parseDecimal(p?.units);
      const price = parseDecimal(p?.price);
      let costBasis = parseDecimal(p?.cost_basis);
      if (units === null || Number.isNaN(units)) { unread(`${label}: units unparseable`); return; }
      if (price === null || Number.isNaN(price)) { unread(`${label}: price unparseable`); return; }
      if (costBasis !== null && !(costBasis >= 0)) {
        errors.push(`${label}: cost_basis unusable; dropped`);
        costBasis = null;
      }
      const ccy = p ? positionCurrency(p) : null;
      if (ccy === UNREADABLE) { unread(`${label}: currency unreadable`); return; }
      if (ccy !== null && !isUsd(ccy)) { skip(`${label}: not in dollars; skipped`); return; }
      if (units < 0) { skip(`${label}: short position; skipped`); return; }

      const row: HoldingRow = {
        linked_account_id: accountId,
        security_id: securityId,
        ticker: str(inst?.symbol),
        figi: str(inst?.figi_instrument?.figi_code),
        kind,
        cusip: null,
        description: str(inst?.description),
        units,
        market_value: units * price,
        cost_basis: costBasis === null ? null : costBasis * units,
        as_of: asOf,
      };
      if (failsPositionSchema(row)) {
        unread(`${label}: invalid position`);
        return;
      }
      add(row);
    });

    addUsdCash(usdCashPositions, false, usdCashPositionDebt);
    if (usdBlank !== null && !usdCashPositionSeen) unread(usdBlank);

    if (unreadable) {
      errors.push(`account ${accountId}: holdings not updated`);
      continue;
    }
    if (partial) incomplete.push(accountId);
    holdings.push(...byId.values());
    accountRow.last_synced_at = asOf;
  }

  return { logins: [...logins.values()], accounts: outAccounts, holdings, errors, incomplete, excluded };
}
