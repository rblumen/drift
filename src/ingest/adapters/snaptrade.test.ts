import { describe, it, expect } from 'vitest';
import fixture from './fixtures/snaptrade-synthetic.json';
import {
  normalizeSnapTrade, parseDecimal, cashKey, secKey,
  type SnapTradeAccountData, type SnapTradePosition,
} from './snaptrade';
import { classifyTicker } from '../../engine/classify';

const ACCOUNTS = fixture.accounts as unknown as SnapTradeAccountData[];

function oneAccount(
  results: SnapTradePosition[],
  overrides: Partial<SnapTradeAccountData> = {},
): SnapTradeAccountData {
  return {
    account: { id: 'acct-x', brokerage_authorization: 'login-x', institution_name: 'Brokerage A' },
    positions: { results, data_freshness: { as_of: '2026-11-20T00:00:00Z' } },
    balances: [],
    ...overrides,
  };
}

describe('cost basis', () => {
  it('SnapTrade reports it per share; the position total is stored', () => {
    const out = normalizeSnapTrade([oneAccount([
      { instrument: { kind: 'etf', id: 's1', symbol: 'VTI' }, units: '50', price: '200', cost_basis: '160' },
    ])]);
    expect(out.holdings[0]).toMatchObject({ market_value: 10000, cost_basis: 8000 });
  });
});

describe('money-market funds also counted in cash', () => {
  const fund = (value: number, o: object = { cash_equivalent: true }) => ({
    instrument: { kind: 'mutualfund', id: `mm${value}`, symbol: 'MMKT' }, units: String(value), price: '1', ...o,
  });
  const run = (positions: SnapTradePosition[], cash: number) => {
    const out = normalizeSnapTrade([oneAccount(positions, { balances: [{ currency: { code: 'USD' }, cash }] })]);
    const of = (f: (h: { kind: string }) => boolean) => out.holdings.filter(f).reduce((s, h) => s + h.market_value, 0);
    return { cash: of(h => h.kind === 'cash'), funds: of(h => h.kind !== 'cash'), incomplete: out.incomplete.length };
  };

  it.each([
    ['cash equal to the fund', [fund(50000)], 50000, { cash: 0, funds: 50000, incomplete: 0 }],
    ['cash beyond the fund', [fund(50000)], 50010.25, { cash: 10.25, funds: 50000, incomplete: 0 }],
    ['two funds', [fund(300), fund(200)], 600, { cash: 100, funds: 500, incomplete: 0 }],
    ['cash a rounding short of the fund', [fund(50000)], 49999.4, { cash: 0, funds: 50000, incomplete: 0 }],
    ['cash clearly not including the fund', [fund(50000)], 0, { cash: 0, funds: 50000, incomplete: 0 }],
    ['cash less than the fund: can\'t tell, so say so', [fund(50000)], 2000, { cash: 2000, funds: 50000, incomplete: 1 }],
    ['flag missing, but cash equals the fund to the cent', [fund(50000, {})], 50000, { cash: 0, funds: 50000, incomplete: 0 }],
    ['flag missing, cash differs', [fund(50000, {})], 700, { cash: 700, funds: 50000, incomplete: 0 }],
    ['flag missing, cash could include it', [fund(300, {})], 350, { cash: 350, funds: 300, incomplete: 1 }],
    ['flag missing, fund slightly above the cash', [fund(50000.37, {})], 50000, { cash: 50000, funds: 50000.37, incomplete: 1 }],
    ['flag missing, fund clearly above the cash', [fund(50100, {})], 50000, { cash: 50000, funds: 50100, incomplete: 0 }],
    ['flag null, cash could include it', [fund(300, { cash_equivalent: null })], 350, { cash: 350, funds: 300, incomplete: 1 }],
    ['flags missing, cash could include the smaller', [fund(300, {}), fund(200, {})], 250, { cash: 250, funds: 500, incomplete: 1 }],
    ['one flagged, one not: the rest could include it', [fund(500), fund(300, {})], 850, { cash: 350, funds: 800, incomplete: 1 }],
    ['one flagged, one not: the rest equals it', [fund(500), fund(300, {})], 800, { cash: 0, funds: 800, incomplete: 0 }],
    ['flagged but not a fund: may only be buying power', [{ ...fund(500), instrument: { kind: 'etf', id: 'e', symbol: 'E' } }], 800, { cash: 800, funds: 500, incomplete: 1 }],
    ['flagged but not a fund, no cash', [{ ...fund(500), instrument: { kind: 'etf', id: 'e', symbol: 'E' } }], 0, { cash: 0, funds: 500, incomplete: 0 }],
    ['flagged crypto is left out, its cash kept', [{ ...fund(500), instrument: { kind: 'crypto', id: 'c', symbol: 'C' } }], 500, { cash: 500, funds: 0, incomplete: 1 }],
    ['a fund not in dollars is not in the dollar cash', [{ ...fund(500), instrument: { kind: 'mutualfund', id: 'c', symbol: 'C', currency: 'CAD' } }], 500, { cash: 500, funds: 0, incomplete: 1 }],
    ['flagged false', [fund(500, { cash_equivalent: false })], 500, { cash: 500, funds: 500, incomplete: 0 }],
  ] as [string, SnapTradePosition[], number, object][])('%s', (_n, positions, cash, expected) => {
    expect(run(positions, cash)).toEqual(expected);
  });

  it('cash sent as a position is reduced too, and marked, since SnapTrade documents only the balance', () => {
    const cash = (n: number) => ({ instrument: { kind: 'cash', code: 'USD' }, units: String(n), price: '1' });
    for (const positions of [[fund(500), cash(800)], [cash(300), fund(500), cash(500)]]) {
      const out = normalizeSnapTrade([oneAccount(positions)]);
      expect(Object.fromEntries(out.holdings.map(h => [h.kind, h.market_value]))).toEqual({ cash: 300, mutualfund: 500 });
      expect(out.incomplete).toEqual(['acct-x']);
    }
  });

  it('two dollar balances are added before the fund is taken out', () => {
    const out = normalizeSnapTrade([oneAccount([fund(500)], { balances: [{ currency: 'USD', cash: 500 }, { currency: 'USD', cash: 100 }] })]);
    expect(out.holdings.find(h => h.kind === 'cash')!.market_value).toBe(100);
  });

  it('a negative dollar balance marks the account, even when another covers it', () => {
    for (const other of [500, 100]) {
      const out = normalizeSnapTrade([oneAccount([], { balances: [{ currency: 'USD', cash: other }, { currency: 'USD', cash: -100 }] })]);
      expect(out.holdings.map(h => h.market_value)).toEqual(other === 500 ? [400] : []);
      expect(out.incomplete).toEqual(['acct-x']);
    }
  });

  it('margin debt beside a fund is still reported', () => {
    expect(run([fund(500)], -100)).toEqual({ cash: 0, funds: 500, incomplete: 1 });
  });
});

describe('holdings SnapTrade has not read', () => {
  it.each([{ holdings_unavailable: true }, { initial_sync_completed: false }])('%j: the account keeps its stored holdings', flags => {
    const data = oneAccount([]);
    data.account.sync_status = { holdings: { last_successful_sync: '2026-11-20T00:00:00Z', ...flags } };
    const out = normalizeSnapTrade([data]);
    expect(out.accounts[0].last_synced_at).toBeNull();
    expect(out.errors).toHaveLength(1);
  });

  it.each([{ holdings_unavailable: false, initial_sync_completed: true }, { holdings_unavailable: null, initial_sync_completed: null }, {}])(
    '%j: an empty account is really empty', flags => {
      const data = oneAccount([]);
      data.account.sync_status = { holdings: flags };
      expect(normalizeSnapTrade([data]).accounts[0].last_synced_at).toBe('2026-11-20T00:00:00.000Z');
    });
});

describe('parseDecimal', () => {
  it('parses decimal strings and finite numbers', () => {
    expect(parseDecimal('161.803')).toBe(161.803);
    expect(parseDecimal(' -2.5 ')).toBe(-2.5);
    expect(parseDecimal('1e3')).toBe(1000);
    expect(parseDecimal('.5')).toBe(0.5);
    expect(parseDecimal(42)).toBe(42);
  });
  it('returns null for null/undefined and NaN for anything unparseable', () => {
    expect(parseDecimal(null)).toBeNull();
    expect(parseDecimal(undefined)).toBeNull();
    for (const bad of ['', 'N/A', '1,000', '12abc', 'Infinity', Infinity, {}, true]) {
      expect(parseDecimal(bad)).toBeNaN();
    }
  });
});

describe('normalizeSnapTrade — synthetic fixture', () => {
  const out = normalizeSnapTrade(ACCOUNTS);

  it('emits one login per brokerage authorization', () => {
    expect(out.logins).toEqual([
      { id: 'login-a-0001', institution: 'Brokerage A', status: 'ok' },
      { id: 'login-b-0002', institution: 'Recordkeeper B', status: 'needs_reauth' },
    ]);
  });

  it('emits a linked_accounts row per account, with mask = last 4 of number', () => {
    expect(out.accounts).toEqual([
      {
        id: 'acct-roth-0001', login_id: 'login-a-0001', institution: 'Brokerage A',
        name: 'Alex Roth IRA', account_type: 'Roth IRA', mask: '1234',
        last_synced_at: '2026-11-20T12:00:00.000Z',
      },
      {
        id: 'acct-401k-0002', login_id: 'login-b-0002', institution: 'Recordkeeper B',
        name: null, account_type: '401K', mask: '5678',
        // No data_freshness: falls back to sync_status.holdings.last_successful_sync.
        last_synced_at: '2026-11-18T08:00:00.000Z',
      },
      {
        id: 'acct-ira-0003', login_id: 'login-a-0001', institution: 'Brokerage A',
        name: 'Sam Traditional IRA', account_type: 'investmentAccount', mask: '9999',
        last_synced_at: null,
      },
    ]);
  });

  it('normalizes supported positions, storing market_value (units × price) and no price', () => {
    const vti = out.holdings.find(h => h.security_id === 'sec-vti');
    expect(vti).toEqual({
      linked_account_id: 'acct-roth-0001', security_id: 'sec-vti', ticker: 'VTI',
      figi: 'BBG000000VTI', kind: 'etf', cusip: null, description: 'Total Stock Market ETF',
      units: 50.5, market_value: 10100, cost_basis: 8080, as_of: '2026-11-20T12:00:00.000Z',
    });
    expect(vti).not.toHaveProperty('price');
  });

  it('keeps a ticker-less holding with ticker null (composition keys it SEC:<id>)', () => {
    const cit = out.holdings.find(h => h.security_id === 'sec-cit-2050');
    expect(cit?.ticker).toBeNull();
    expect(cit?.market_value).toBe(3000);
    expect(cit?.cost_basis).toBeNull();
    expect(cit?.description).toBe('Collective Trust 2050');
  });

  it('treats a money-market fund as an ordinary fund (missing cash_equivalent is fine)', () => {
    const mm = out.holdings.find(h => h.security_id === 'sec-vmfxx');
    expect(mm).toMatchObject({ ticker: 'VMFXX', kind: 'mutualfund', market_value: 1000 });
  });

  it('takes cash from balances as CASH:<currency>, and does not double-count a kind:cash position', () => {
    const cash = out.holdings.filter(h => h.linked_account_id === 'acct-roth-0001' && h.kind === 'cash');
    expect(cash).toEqual([expect.objectContaining({
      security_id: 'CASH:USD', ticker: 'CASH:USD', market_value: 500, units: 500,
    })]);
  });

  it('classifies CASH:USD as CASH', () => {
    expect(classifyTicker(cashKey('usd'))).toBe('CASH');
  });

  it('sends unsupported kinds to errors, keeping the rest and marking the account incomplete', () => {
    const roth = out.holdings.filter(h => h.linked_account_id === 'acct-roth-0001').map(h => h.security_id);
    expect(roth.sort()).toEqual(['CASH:USD', 'sec-cit-2050', 'sec-vmfxx', 'sec-vti']);
    expect(out.incomplete).toEqual(['acct-roth-0001']);
    expect(out.errors).toEqual(expect.arrayContaining([
      expect.stringMatching(/acct-roth-0001: position 4 \(sec-opt-1\): unsupported kind "option"/),
    ]));
  });

  it('gives an account with missing positions/balances no holdings and an error', () => {
    expect(out.holdings.some(h => h.linked_account_id === 'acct-ira-0003')).toBe(false);
    expect(out.errors).toContain('account acct-ira-0003: positions unavailable; holdings not updated');
  });

  it('keeps errors free of amounts, names and account numbers', () => {
    const text = out.errors.join('\n');
    for (const secret of ['Alex', 'Sam', '1234', 'XX0000', '50.5', '8080', 'Bad units', 'BADU']) {
      expect(text).not.toContain(secret);
    }
  });

  it('every holding passes positionSchema under its composition key', async () => {
    const { positionSchema } = await import('../schema');
    for (const h of out.holdings) {
      const r = positionSchema.safeParse({
        accountId: h.linked_account_id, ticker: h.ticker ?? secKey(h.security_id),
        marketValue: h.market_value, ...(h.cost_basis !== null ? { costBasis: h.cost_basis } : {}),
      });
      expect(r.success).toBe(true);
    }
  });
});

describe('normalizeSnapTrade — edge cases', () => {
  it('uses a kind:cash position when balances report no cash for that currency', () => {
    const out = normalizeSnapTrade([oneAccount([
      { instrument: { kind: 'cash', code: 'USD' }, units: '250', price: '1' },
    ])]);
    expect(out.holdings).toEqual([expect.objectContaining({ security_id: 'CASH:USD', market_value: 250 })]);
  });

  it('skips zero cash; a blank cash figure marks the account incomplete', () => {
    const out = normalizeSnapTrade([oneAccount([], {
      balances: [{ currency: { code: 'USD' }, cash: 0 }, { currency: 'CAD', cash: null }],
    })]);
    expect(out.holdings).toEqual([]);
    expect(out.errors).toEqual(['account acct-x: CASH:CAD blank; skipped']);
    expect(out.incomplete).toEqual(['acct-x']);
    expect(out.accounts[0].last_synced_at).toBe('2026-11-20T00:00:00.000Z');
  });

  it('accepts a string cash balance and a plain-string currency', () => {
    const out = normalizeSnapTrade([oneAccount([], { balances: [{ currency: 'usd', cash: '12.34' }] })]);
    expect(out.holdings[0]).toMatchObject({ security_id: 'CASH:USD', market_value: 12.34 });
  });

  it('skips margin debt and short positions, and marks the account incomplete', () => {
    const out = normalizeSnapTrade([oneAccount([
      { instrument: { kind: 'stock', id: 's1', symbol: 'VTI' }, units: '-10', price: '200' },
    ], { balances: [{ currency: { code: 'USD' }, cash: '-100' }] })]);
    expect(out.holdings).toEqual([]);
    expect(out.errors).toHaveLength(2);
    expect(out.incomplete).toEqual(['acct-x']);
    expect(out.accounts[0].last_synced_at).not.toBeNull();
  });

  const good = { instrument: { kind: 'stock', id: 'ok', symbol: 'OK' }, units: '1', price: '1' };
  it.each([
    ['price null', { instrument: { kind: 'stock', id: 'a', symbol: 'A' }, units: '1', price: null }],
    ['price text', { instrument: { kind: 'stock', id: 'a', symbol: 'A' }, units: '1', price: 'x' }],
    ['units null', { instrument: { kind: 'stock', id: 'a', symbol: 'A' }, units: null, price: '1' }],
    ['no kind', { instrument: { id: 'c', symbol: 'C' }, units: '1', price: '1' }],
    ['no id', { instrument: { kind: 'etf', symbol: 'F' }, units: '1', price: '1' }],
    ['no instrument', { instrument: null, units: '1', price: '1' }],
    ['cash text', { instrument: { kind: 'cash', code: 'USD' }, units: 'x', price: '1' }],
  ] as [string, SnapTradePosition][])('one unreadable position (%s): the whole account keeps its stored holdings', (_n, bad) => {
    const out = normalizeSnapTrade([oneAccount([good, bad])]);
    expect(out.holdings).toEqual([]);
    expect(out.accounts[0].last_synced_at).toBeNull();
    expect(out.errors.length).toBeGreaterThan(0);
  });

  it('an unreadable cash balance keeps the stored holdings too', () => {
    for (const b of [{ currency: 'USD', cash: 'abc' }, { currency: null, cash: '5' }]) {
      expect(normalizeSnapTrade([oneAccount([good], { balances: [b] })]).accounts[0].last_synced_at).toBeNull();
    }
  });

  it.each([
    [[{ currency: { code: 'USD' }, cash: null }]], [[null]], [['x']], [[{ cash: null }]], [[{ currency: { code: null }, cash: null }]],
  ])('blank cash %j keeps the stored holdings', balances => {
    const out = normalizeSnapTrade([oneAccount([good], { balances: balances as never })]);
    expect([out.holdings, out.accounts[0].last_synced_at]).toEqual([[], null]);
  });

  it('a blank dollar balance is fine when a cash position gives the amount', () => {
    const cash = (units: string) => ({ instrument: { kind: 'cash', code: 'USD' }, units, price: '1' });
    const blank = { currency: { code: 'USD' }, cash: null };
    const go = (positions: SnapTradePosition[], balances: unknown[]) =>
      normalizeSnapTrade([oneAccount(positions, { balances: balances as never })]);
    const ok = go([good, cash('300')], [blank]);
    expect(ok.holdings.find(h => h.kind === 'cash')!.market_value).toBe(300);
    expect([ok.holdings.length, ok.incomplete]).toEqual([2, []]);
    expect(go([good, cash('0')], [blank]).accounts[0].last_synced_at).not.toBeNull();
    // Nothing gives the blank part: another currency, an unreadable amount, a second balance.
    const cad = { instrument: { kind: 'cash', code: 'CAD' }, units: '300', price: '1' };
    expect(go([good, cad], [blank]).holdings).toEqual([]);
    expect(go([good, cash('x')], [blank]).holdings).toEqual([]);
    expect(go([good], [blank, { currency: { code: 'USD' }, cash: 100 }]).holdings).toEqual([]);
  });

  it('a blank position currency falls back to the security\'s', () => {
    const etf = (currency: string | null) => ({ instrument: { kind: 'etf', id: 'xic', symbol: 'XIC', currency }, units: '100', price: '40', currency: null });
    const cad = normalizeSnapTrade([oneAccount([etf('CAD')])]);
    expect([cad.holdings, cad.incomplete]).toEqual([[], ['acct-x']]);
    for (const c of ['USD', null]) {
      expect(normalizeSnapTrade([oneAccount([etf(c)])]).holdings[0].market_value).toBe(4000);
    }
  });

  it.each(['crypto', 'tokenized_asset', 'option', 'some_new_kind'])('%s is left out, and the account marked incomplete', kind => {
    const out = normalizeSnapTrade([oneAccount([good, { instrument: { kind, id: 'd', symbol: 'D' }, units: '1', price: '1' }])]);
    expect(out.holdings.map(h => h.security_id)).toEqual(['ok']);
    expect(out.incomplete).toEqual(['acct-x']);
    expect(out.accounts[0].last_synced_at).not.toBeNull();
  });

  it('an object-form currency is read by its code (#316)', () => {
    for (const where of ['position', 'instrument'] as const) {
      const pos = (code: string): SnapTradePosition => where === 'position'
        ? { ...good, instrument: { kind: 'etf', id: 'xic', symbol: 'XIC' }, currency: { code } }
        : { ...good, instrument: { kind: 'etf', id: 'xic', symbol: 'XIC', currency: { code } }, currency: null };
      const cad = normalizeSnapTrade([oneAccount([good, pos('CAD')])]);
      expect([cad.holdings.map(h => h.security_id), cad.incomplete]).toEqual([['ok'], ['acct-x']]);
      const usd = normalizeSnapTrade([oneAccount([good, pos('usd')])]);
      expect([usd.holdings.map(h => h.security_id), usd.incomplete]).toEqual([['ok', 'xic'], []]);
    }
  });

  it.each([
    ['an object with no code', { code: null }],
    ['an empty object', {}],
    ['a number', 840],
  ])('a currency present but unreadable (%s) is not counted as dollars: the account is not read (#316)', (_, currency) => {
    for (const p of [
      { ...good, currency } as unknown as SnapTradePosition,
      { ...good, instrument: { ...good.instrument, currency }, currency: null } as unknown as SnapTradePosition,
    ]) {
      const out = normalizeSnapTrade([oneAccount([p])]);
      expect(out.holdings).toEqual([]);
      expect(out.accounts[0].last_synced_at).toBeNull();
      expect(out.errors.join(' ')).toContain('currency unreadable');
    }
  });

  it('absent currency on the position and its security is taken as dollars (#316)', () => {
    for (const currency of [undefined, null, '  ']) {
      const out = normalizeSnapTrade([oneAccount([{ ...good, currency, instrument: { ...good.instrument, currency } }])]);
      expect([out.holdings.map(h => h.security_id), out.incomplete]).toEqual([['ok'], []]);
    }
  });

  it('other currencies are left out, never counted as dollars', () => {
    const out = normalizeSnapTrade([oneAccount([good, { ...good, instrument: { kind: 'etf', id: 'xic', symbol: 'XIC' }, currency: 'CAD' }], {
      balances: [{ currency: { code: 'CAD' }, cash: '1000' }, { currency: 'usd', cash: '7' }],
    })]);
    expect(out.holdings.map(h => [h.security_id, h.market_value])).toEqual([['CASH:USD', 7], ['ok', 1]]);
    expect(out.incomplete).toEqual(['acct-x']);
    const empty = normalizeSnapTrade([oneAccount([good], { balances: [{ currency: 'CAD', cash: 0 }] })]);
    expect(empty.incomplete).toEqual([]);
  });

  it('an unreadable cost basis is dropped; the position is kept', () => {
    const out = normalizeSnapTrade([oneAccount([{ ...good, cost_basis: '?' }])]);
    expect(out.holdings).toEqual([expect.objectContaining({ security_id: 'ok', cost_basis: null })]);
    expect(out.incomplete).toEqual([]);
  });

  it.each([{ is_paper: true }, { account_category: 'LOC' }])('%j: not the user\'s investments, so left out entirely', extra => {
    const data = oneAccount([good]);
    Object.assign(data.account, extra);
    const out = normalizeSnapTrade([data]);
    expect([out.accounts, out.holdings, out.excluded]).toEqual([[], [], ['acct-x']]);
  });

  it.each(['closed', 'archived'])('a %s account is synced as reported, but marked incomplete', status => {
    const data = oneAccount([good]);
    data.account.status = status;
    expect(normalizeSnapTrade([data]).incomplete).toEqual(['acct-x']);
  });

  it('accepts every supported kind, case-insensitively', () => {
    const kinds = ['stock', 'ETF', 'mutualfund', 'cef', 'adr', 'preferred_stock', 'bond', 'other'];
    const out = normalizeSnapTrade([oneAccount(kinds.map((kind, i) => ({
      instrument: { kind, id: `s${i}`, symbol: `T${i}` }, units: '1', price: '1',
    })))]);
    expect(out.holdings.map(h => h.kind)).toEqual(kinds.map(k => k.toLowerCase()));
    expect(out.errors).toEqual([]);
  });

  it('sums repeated rows for one security (PK is account + security)', () => {
    const out = normalizeSnapTrade([oneAccount([
      { instrument: { kind: 'etf', id: 's1', symbol: 'VTI' }, units: '1', price: '100', cost_basis: '90' },
      { instrument: { kind: 'etf', id: 's1', symbol: 'VTI' }, units: '2', price: '100', cost_basis: '150' },
      { instrument: { kind: 'etf', id: 's2', symbol: 'BND' }, units: '1', price: '70', cost_basis: '60' },
      { instrument: { kind: 'etf', id: 's2', symbol: 'BND' }, units: '1', price: '70' },
    ])]);
    expect(out.holdings).toEqual([
      expect.objectContaining({ security_id: 's1', units: 3, market_value: 300, cost_basis: 390 }),
      // One lot without a basis: the aggregate is unknown.
      expect.objectContaining({ security_id: 's2', units: 2, market_value: 140, cost_basis: null }),
    ]);
  });

  it('tolerates extra fields and nulls', () => {
    const out = normalizeSnapTrade([oneAccount([], {
      account: {
        id: 'acct-x', brokerage_authorization: 'login-x', name: null, number: null,
        institution_name: null, raw_type: null, status: null, sync_status: null,
      },
      connection: { brokerage: { name: 'Brokerage A' } },
    })]);
    expect(out.accounts).toEqual([{
      id: 'acct-x', login_id: 'login-x', institution: 'Brokerage A', name: null,
      account_type: null, mask: null, last_synced_at: '2026-11-20T00:00:00.000Z',
    }]);
    expect(out.logins).toEqual([{ id: 'login-x', institution: 'Brokerage A', status: 'ok' }]);
    expect(out.errors).toEqual([]);
  });

  it.each(['not a date', '2030', '2026-11-25T00:00:00Z', null])('never stamps the time we fetched: as_of %j is no usable timestamp', as_of => {
    const out = normalizeSnapTrade([oneAccount([], { positions: { results: [], data_freshness: { as_of } }, fetchedAt: '2026-11-21T00:00:00Z' })]);
    expect(out.accounts[0].last_synced_at).toBeNull();
  });

  it('a timestamp slightly ahead of our clock is capped, and written the way Postgres reads it', () => {
    const at = (as_of: string) => normalizeSnapTrade([oneAccount([], { positions: { results: [], data_freshness: { as_of } }, fetchedAt: '2026-11-21T00:00:00.000Z' })]).accounts[0].last_synced_at;
    expect(at('2026-11-21T06:00:00Z')).toBe('2026-11-21T00:00:00.000Z');
    expect(at('2026-11-20 05:00:00.123456+00:00')).toBe('2026-11-20T05:00:00.123Z');
  });

  it('positions without a results array are unavailable, not empty', () => {
    const out = normalizeSnapTrade([oneAccount([], { positions: { results: null, data_freshness: { as_of: '2026-11-20T00:00:00Z' } } })]);
    expect(out.accounts[0].last_synced_at).toBeNull();
  });

  it('errors when no usable timestamp exists', () => {
    const without = normalizeSnapTrade([oneAccount([
      { instrument: { kind: 'etf', id: 's1', symbol: 'VTI' }, units: '1', price: '1' },
    ], { positions: { results: [] } })]);
    expect(without.holdings).toEqual([]);
    expect(without.accounts[0].last_synced_at).toBeNull();
    expect(without.errors).toEqual(['account acct-x: no holdings timestamp; holdings not updated']);
  });

  it('skips accounts with no id, no login, or a duplicate id', () => {
    const out = normalizeSnapTrade([
      { account: { id: '' } },
      { account: { id: 'acct-y' } },
      oneAccount([]),
      oneAccount([]),
    ]);
    expect(out.accounts.map(a => a.id)).toEqual(['acct-x']);
    expect(out.errors).toEqual([
      'account: missing id; skipped',
      'account acct-y: no brokerage_authorization; skipped',
      'account acct-x: duplicate in input; skipped',
    ]);
  });

  it('flags missing balances as incomplete', () => {
    const out = normalizeSnapTrade([oneAccount([
      { instrument: { kind: 'etf', id: 's1', symbol: 'VTI' }, units: '1', price: '1' },
    ], { balances: undefined })]);
    expect(out.holdings).toEqual([]);
    expect(out.errors).toEqual(['account acct-x: balances unavailable; holdings not updated']);
  });

  it('returns empty output for empty input', () => {
    expect(normalizeSnapTrade([])).toEqual({ logins: [], accounts: [], holdings: [], errors: [], incomplete: [], excluded: [] });
  });
});
