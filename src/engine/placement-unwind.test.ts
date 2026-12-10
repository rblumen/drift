import { describe, it, expect } from 'vitest';
import type { Account, AssetClass, Flag, Strategy, ValuesByAccount } from './types';
import { ALL_ASSET_CLASSES } from './types';
import { DEFAULT_STRATEGY } from './strategy';
import { unwindNeutralSwaps } from './placement';
import { zeroByClass } from './utils';

// Step 7.8 (#408): unwind swaps that move classes between accounts for no
// placement gain. These call the step directly so each guard is tested alone.

const ROTH: Account = { id: 'roth', name: 'Roth', institution: 'S', type: 'ROTH_IRA' };
const K401: Account = { id: 'k401', name: '401k', institution: 'S', type: 'FOUR_OH_ONE_K' };
const K402: Account = { id: 'k402', name: '401k two', institution: 'S', type: 'FOUR_OH_ONE_K' };
const TAX:  Account = { id: 'tax',  name: 'Brokerage', institution: 'S', type: 'TAXABLE' };

type Values = Partial<Record<AssetClass, number>>;
const grid = (rows: Record<string, Values>): ValuesByAccount =>
  Object.fromEntries(Object.entries(rows).map(([id, v]) => [id, { ...zeroByClass(), ...v }]));
const allowAll = (accounts: Account[]) =>
  Object.fromEntries(accounts.map(a => [a.id, new Set(ALL_ASSET_CLASSES)]));
const strategy = (placement: Partial<Strategy['placement']> = {}): Strategy =>
  ({ ...DEFAULT_STRATEGY, placement: { ...DEFAULT_STRATEGY.placement, ...placement } });

function run(
  accounts: Account[], current: ValuesByAccount, target: ValuesByAccount,
  opts: { strategy?: Strategy; allowed?: Record<string, Set<AssetClass>>; flags?: Flag[] } = {},
) {
  const before = JSON.parse(JSON.stringify(target)) as ValuesByAccount;
  const flags = opts.flags ?? [];
  unwindNeutralSwaps(accounts, current, target, opts.allowed ?? allowAll(accounts), opts.strategy ?? strategy(), flags);
  return { before, flags };
}
const turnover = (current: ValuesByAccount, target: ValuesByAccount) =>
  Object.keys(target).reduce((s, id) =>
    s + ALL_ASSET_CLASSES.reduce((t, ac) => t + Math.abs(target[id][ac] - current[id][ac]), 0), 0);

describe('Goal 10: step 7.8 — unwindNeutralSwaps (#408)', () => {
  // Roth holds gold, the 401k holds crypto; placement gave the Roth's room to crypto.
  const current = () => grid({ roth: { PRECIOUS_METALS: 3000 }, k401: { CRYPTO: 2000, US_LARGE_CAP: 2000 } });
  const swapped = () => grid({ roth: { CRYPTO: 3000 }, k401: { PRECIOUS_METALS: 4000 } });

  it('undoes a swap between two classes with identical preference lists', () => {
    const cur = current(), tgt = swapped();
    run([ROTH, K401], cur, tgt);
    expect(tgt.roth.PRECIOUS_METALS).toBe(3000);
    expect(tgt.roth.CRYPTO).toBe(0);
    expect(tgt.k401.CRYPTO).toBe(3000);
    expect(tgt.k401.PRECIOUS_METALS).toBe(1000);
  });

  it('keeps every account total and every household class total', () => {
    const cur = current(), tgt = swapped();
    const { before } = run([ROTH, K401], cur, tgt);
    for (const id of ['roth', 'k401']) {
      const sum = (g: ValuesByAccount) => ALL_ASSET_CLASSES.reduce((s, ac) => s + g[id][ac], 0);
      expect(sum(tgt)).toBeCloseTo(sum(before), 6);
    }
    for (const ac of ALL_ASSET_CLASSES) {
      expect(tgt.roth[ac] + tgt.k401[ac]).toBeCloseTo(before.roth[ac] + before.k401[ac], 6);
    }
  });

  it('never trades more than before, and never creates or enlarges a sell', () => {
    const cur = current(), tgt = swapped();
    const { before } = run([ROTH, K401], cur, tgt);
    expect(turnover(cur, tgt)).toBeLessThan(turnover(cur, before));
    for (const id of ['roth', 'k401']) {
      for (const ac of ALL_ASSET_CLASSES) {
        const sellBefore = Math.max(0, cur[id][ac] - before[id][ac]);
        const sellAfter  = Math.max(0, cur[id][ac] - tgt[id][ac]);
        expect(sellAfter).toBeLessThanOrEqual(sellBefore + 1e-9);
      }
    }
  });

  it('leaves a swap alone when one class would land in a worse home', () => {
    // Crypto prefers the Roth; large cap here prefers the 401k. Sending crypto to
    // the 401k and large cap to the Roth would worsen both, so nothing moves.
    const cur = grid({ roth: { US_LARGE_CAP: 3000 }, k401: { CRYPTO: 3000 } });
    const tgt = grid({ roth: { CRYPTO: 3000 }, k401: { US_LARGE_CAP: 3000 } });
    const { before } = run([ROTH, K401], cur, tgt, {
      strategy: strategy({ CRYPTO: ['TAX_FREE', 'TAX_DEFERRED'], US_LARGE_CAP: ['TAX_DEFERRED', 'TAX_FREE'] }),
    });
    expect(tgt).toEqual(before);
  });

  it('undoes a relocation between two accounts of the same tier', () => {
    const cur = grid({ k401: { EMERGING_INTL: 5000 }, k402: { US_LARGE_CAP: 5000 } });
    const tgt = grid({ k401: { US_LARGE_CAP: 5000 }, k402: { EMERGING_INTL: 5000 } });
    run([K401, K402], cur, tgt);
    expect(tgt).toEqual(cur);
  });

  it('does not hand a class to an account that may not hold it', () => {
    const cur = current(), tgt = swapped();
    const allowed = allowAll([ROTH, K401]);
    allowed.k401.delete('CRYPTO');
    const { before } = run([ROTH, K401], cur, tgt, { allowed });
    expect(tgt).toEqual(before);
  });

  it('does not take a class away from the account that concentrates it', () => {
    const cur = current(), tgt = swapped();
    const k = { ...K401, concentrateClasses: ['PRECIOUS_METALS' as AssetClass] };
    const { before } = run([ROTH, k], cur, tgt);
    expect(tgt).toEqual(before);
  });

  it('does not move spilled bonds out of tax-deferred space into a Roth (#319)', () => {
    // Bonds spilled into the 401k; large cap is equally at home in either account.
    // Keeping the Roth's bonds would undo the tax-deferred-first spill, so no move.
    const cur = grid({ roth: { FIXED_INCOME: 4000 }, k401: { US_LARGE_CAP: 4000 } });
    const tgt = grid({ roth: { US_LARGE_CAP: 4000 }, k401: { FIXED_INCOME: 4000 } });
    const { before } = run([ROTH, K401], cur, tgt, {
      strategy: strategy({ FIXED_INCOME: ['TAXABLE'], US_LARGE_CAP: [] }),
    });
    expect(tgt).toEqual(before);
  });

  it('never enlarges a taxable sell', () => {
    const cur = grid({ tax: { US_LARGE_CAP: 5000 }, roth: { EMERGING_INTL: 5000 } });
    const tgt = grid({ tax: { EMERGING_INTL: 5000 }, roth: { US_LARGE_CAP: 5000 } });
    const { before } = run([TAX, ROTH], cur, tgt);
    for (const ac of ALL_ASSET_CLASSES) {
      expect(Math.max(0, cur.tax[ac] - tgt.tax[ac])).toBeLessThanOrEqual(Math.max(0, cur.tax[ac] - before.tax[ac]) + 1e-9);
    }
  });

  it('moves the spillover flag to the class that now sits outside its first choice', () => {
    const cur = current(), tgt = swapped();
    const flags: Flag[] = [{
      kind: 'PLACEMENT_SPILLOVER', assetClass: 'PRECIOUS_METALS', bucket: 'TAX_DEFERRED', amountUsd: 4000,
      preferredBucket: 'TAX_FREE', occupiedBy: [{ kind: 'PLACED_CLASS', assetClass: 'CRYPTO', amountUsd: 3000 }],
    }];
    run([ROTH, K401], cur, tgt, { flags });
    const spill = (ac: AssetClass) =>
      flags.find(f => f.kind === 'PLACEMENT_SPILLOVER' && f.assetClass === ac) as Extract<Flag, { kind: 'PLACEMENT_SPILLOVER' }> | undefined;
    expect(spill('PRECIOUS_METALS')?.amountUsd).toBe(1000);
    expect(spill('PRECIOUS_METALS')?.occupiedBy).toBeUndefined();
    expect(spill('CRYPTO')?.amountUsd).toBe(3000);
  });
});
