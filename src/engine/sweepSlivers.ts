import type { Account, AssetClass, Trade, ClassValues } from './types.js';
import { EPSILON } from './utils.js';

/**
 * Step 8.65 — sell a holding out instead of leaving a sliver (#416, Goal 10).
 *
 * A sell that stops just short of a slot's whole unlocked value leaves a few
 * dollars behind: too small to trade later (below minTradeUsd), so the user is
 * left to clean it up by hand. When a sell would leave less than minTradeUsd in
 * its slot, sell the slot out and send the extra dollars to the account's
 * largest buy, so the account still nets to its cash flow. Each class moves at
 * most minTradeUsd further, the same allowance dust suppression already uses.
 *
 * An account with no buy (it is only raising cash) takes the extra out of
 * another of its sells instead, when that sell stays a real trade and leaves no
 * sliver of its own. If neither works the sell is left as it is.
 *
 * Slots that hold part of a blended fund are skipped (`skipSlots`): the class's
 * remainder there is not a holding's remainder, and Step 8.7 applies the same
 * rule to the fund as a whole.
 *
 * Mutates `trades` in place.
 */
export function sweepSlivers(
  trades: Trade[],
  accounts: Account[],
  unlockedCurrent: Record<string, ClassValues>,
  minTradeUsd: number,
  skipSlots: Record<string, Set<AssetClass>> = {},
): void {
  if (minTradeUsd <= EPSILON) return;
  for (const acct of accounts) {
    const held = unlockedCurrent[acct.id];
    if (!held) continue;
    const plain = (t: Trade) => t.accountId === acct.id && !t.forceTicker && !t.excludeTickers;
    const leftAfter = (t: Trade) => held[t.assetClass] + t.deltaUsd;

    for (let i = 0; i < trades.length; i++) {
      const sell = trades[i];
      if (!plain(sell) || sell.deltaUsd >= 0) continue;
      if (skipSlots[acct.id]?.has(sell.assetClass)) continue;
      const sliver = leftAfter(sell);
      if (sliver <= EPSILON || sliver >= minTradeUsd) continue;

      // Where the extra dollars go: the largest buy, else another sell that can
      // give them up and still be a real trade with a real remainder.
      let to = -1;
      for (let j = 0; j < trades.length; j++) {
        const t = trades[j];
        if (j === i || !plain(t) || t.deltaUsd <= 0) continue;
        if (to < 0 || t.deltaUsd > trades[to].deltaUsd) to = j;
      }
      if (to < 0) {
        for (let j = 0; j < trades.length; j++) {
          const t = trades[j];
          if (j === i || !plain(t) || t.deltaUsd >= 0) continue;
          if (-(t.deltaUsd + sliver) < minTradeUsd) continue;          // must stay a real trade
          if (leftAfter(t) + sliver < minTradeUsd) continue;           // and leave no sliver itself
          if (to < 0 || t.deltaUsd < trades[to].deltaUsd) to = j;
        }
      }
      if (to < 0) continue;

      trades[i] = { ...sell, deltaUsd: -held[sell.assetClass] };
      trades[to] = { ...trades[to], deltaUsd: trades[to].deltaUsd + sliver };
    }
  }
}
