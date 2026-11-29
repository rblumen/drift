// Ticker refs: how server logs and Sentry name a security without naming it
// (spec-account-linking §8).
//
//   ref = 'tk_' + first 10 hex chars of HMAC-SHA256(TICKER_REF_KEY, input)
//   input = the ticker, or `SEC:<security_id>` for a ticker-less holding
//
// The key is a server-only secret, so log and error vendors can't reverse a ref;
// a maintainer can, by computing refs for candidate tickers locally with the same
// key (scripts/admin/ticker-ref.ts, to come). Never send refs to analytics.
//
// Key bytes: the TICKER_REF_KEY string as UTF-8, exactly as stored (the runbook
// generates base64 text; it is not decoded). The admin script must do the same.
// Tickers are trimmed and upper-cased first, so `vti ` and `VTI` share a ref.

import { createHmac } from 'node:crypto';
import { env } from './env.js';

export type TickerRefInput = { ticker: string } | { securityId: string };

const MIN_KEY_LENGTH = 32;

export function tickerRefInput(input: TickerRefInput): string {
  if ('ticker' in input) {
    const ticker = input.ticker.trim().toUpperCase();
    if (ticker === '') throw new Error('tickerRef: empty ticker');
    return ticker;
  }
  const id = input.securityId.trim();
  if (id === '') throw new Error('tickerRef: empty security ID');
  return `SEC:${id}`;
}

export function tickerRef(input: TickerRefInput, key: string = env.tickerRefKey()): string {
  if (key.length < MIN_KEY_LENGTH) throw new Error('TICKER_REF_KEY is too short');
  const digest = createHmac('sha256', Buffer.from(key, 'utf8')).update(tickerRefInput(input), 'utf8').digest('hex');
  return `tk_${digest.slice(0, 10)}`;
}
