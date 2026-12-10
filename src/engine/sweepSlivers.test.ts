// Step 8.65 — sell a slot out instead of leaving a sliver (#416).
import { describe, it, expect } from 'vitest';
import { sweepSlivers } from './sweepSlivers';
import { ALL_ASSET_CLASSES } from './types';
import type { Account, AssetClass, ClassValues, Trade } from './types';

const acct = { id: 'ira', name: 'IRA', institution: 'Schwab', type: 'TRADITIONAL_IRA' } as Account;
const values = (v: Partial<Record<AssetClass, number>>): ClassValues =>
  Object.fromEntries(ALL_ASSET_CLASSES.map(ac => [ac, v[ac] ?? 0])) as ClassValues;
const t = (assetClass: AssetClass, deltaUsd: number, extra: Partial<Trade> = {}): Trade =>
  ({ accountId: 'ira', assetClass, deltaUsd, inTaxableAccount: false, ...extra });
const sweep = (trades: Trade[], held: Partial<Record<AssetClass, number>>, min = 100, skip = {}) => {
  sweepSlivers(trades, [acct], { ira: values(held) }, min, skip);
  return trades.map(x => [x.assetClass, x.deltaUsd]);
};

describe('sweepSlivers (#416)', () => {
  it('sells the slot out and adds the extra to the largest buy', () => {
    const out = sweep(
      [t('DEVELOPED_INTL', -10_000), t('PRECIOUS_METALS', 4_000), t('US_LARGE_CAP', 6_000)],
      { DEVELOPED_INTL: 10_017 },
    );
    expect(out).toEqual([['DEVELOPED_INTL', -10_017], ['PRECIOUS_METALS', 4_000], ['US_LARGE_CAP', 6_017]]);
  });

  it('keeps the account net unchanged', () => {
    const trades = [t('DEVELOPED_INTL', -10_000), t('PRECIOUS_METALS', 9_500)];
    sweep(trades, { DEVELOPED_INTL: 10_099 });
    expect(trades.reduce((s, x) => s + x.deltaUsd, 0)).toBeCloseTo(-500, 6);
  });

  it('leaves a remainder of minTradeUsd or more alone', () => {
    const out = sweep([t('DEVELOPED_INTL', -10_000), t('PRECIOUS_METALS', 10_000)], { DEVELOPED_INTL: 10_100 });
    expect(out).toEqual([['DEVELOPED_INTL', -10_000], ['PRECIOUS_METALS', 10_000]]);
  });

  it('leaves a full sale alone', () => {
    const out = sweep([t('DEVELOPED_INTL', -10_000), t('PRECIOUS_METALS', 10_000)], { DEVELOPED_INTL: 10_000 });
    expect(out).toEqual([['DEVELOPED_INTL', -10_000], ['PRECIOUS_METALS', 10_000]]);
  });

  it('with no buy, takes the extra out of another sell that can spare it', () => {
    const out = sweep(
      [t('DEVELOPED_INTL', -10_000), t('US_LARGE_CAP', -5_000)],
      { DEVELOPED_INTL: 10_040, US_LARGE_CAP: 20_000 },
    );
    expect(out).toEqual([['DEVELOPED_INTL', -10_040], ['US_LARGE_CAP', -4_960]]);
  });

  it('with no buy, does not move the sliver onto another holding', () => {
    // The only other sell is a full sale: giving it the 40 back would leave 40 there.
    const out = sweep(
      [t('DEVELOPED_INTL', -10_000), t('US_LARGE_CAP', -5_000)],
      { DEVELOPED_INTL: 10_040, US_LARGE_CAP: 5_000 },
    );
    expect(out).toEqual([['DEVELOPED_INTL', -10_000], ['US_LARGE_CAP', -5_000]]);
  });

  it('skips slots that hold part of a blended fund, and blended-fund legs', () => {
    const skipped = sweep(
      [t('DEVELOPED_INTL', -10_000), t('PRECIOUS_METALS', 10_000)],
      { DEVELOPED_INTL: 10_017 }, 100, { ira: new Set<AssetClass>(['DEVELOPED_INTL']) },
    );
    expect(skipped).toEqual([['DEVELOPED_INTL', -10_000], ['PRECIOUS_METALS', 10_000]]);
    const leg = sweep(
      [t('DEVELOPED_INTL', -10_000, { forceTicker: 'VTWAX' }), t('PRECIOUS_METALS', 10_000)],
      { DEVELOPED_INTL: 10_017 },
    );
    expect(leg).toEqual([['DEVELOPED_INTL', -10_000], ['PRECIOUS_METALS', 10_000]]);
  });

  it('does nothing when there is no minimum trade size', () => {
    const out = sweep([t('DEVELOPED_INTL', -10_000), t('PRECIOUS_METALS', 10_000)], { DEVELOPED_INTL: 10_017 }, 0);
    expect(out).toEqual([['DEVELOPED_INTL', -10_000], ['PRECIOUS_METALS', 10_000]]);
  });
});
