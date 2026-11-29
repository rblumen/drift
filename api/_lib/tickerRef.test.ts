import { createHmac, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tickerRef } from './tickerRef.js';

const key = randomBytes(32).toString('base64');

describe('tickerRef', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is tk_ + 10 lowercase hex chars', () => {
    expect(tickerRef({ ticker: 'VTI' }, key)).toMatch(/^tk_[0-9a-f]{10}$/);
  });

  it('matches the spec formula: first 10 hex of HMAC-SHA256(key, ticker)', () => {
    const expected = createHmac('sha256', key).update('VTI').digest('hex').slice(0, 10);
    expect(tickerRef({ ticker: 'VTI' }, key)).toBe(`tk_${expected}`);
    const sec = createHmac('sha256', key).update('SEC:abc-123').digest('hex').slice(0, 10);
    expect(tickerRef({ securityId: 'abc-123' }, key)).toBe(`tk_${sec}`);
  });

  it('is deterministic, case- and whitespace-insensitive for tickers', () => {
    expect(tickerRef({ ticker: 'VTI' }, key)).toBe(tickerRef({ ticker: 'VTI' }, key));
    expect(tickerRef({ ticker: ' vti ' }, key)).toBe(tickerRef({ ticker: 'VTI' }, key));
  });

  it('separates tickers, security IDs, and keys', () => {
    expect(tickerRef({ ticker: 'VTI' }, key)).not.toBe(tickerRef({ ticker: 'BND' }, key));
    expect(tickerRef({ ticker: 'X' }, key)).not.toBe(tickerRef({ securityId: 'X' }, key));
    expect(tickerRef({ ticker: 'VTI' }, key)).not.toBe(tickerRef({ ticker: 'VTI' }, randomBytes(32).toString('base64')));
  });

  it('never contains the ticker', () => {
    expect(tickerRef({ ticker: 'VTI' }, key).toUpperCase()).not.toContain('VTI');
  });

  it('rejects empty input and short keys', () => {
    expect(() => tickerRef({ ticker: '  ' }, key)).toThrow();
    expect(() => tickerRef({ securityId: '' }, key)).toThrow();
    expect(() => tickerRef({ ticker: 'VTI' }, 'short')).toThrow(/too short/);
  });

  it('reads TICKER_REF_KEY by default and names it when missing', () => {
    vi.stubEnv('TICKER_REF_KEY', '');
    expect(() => tickerRef({ ticker: 'VTI' })).toThrow(/TICKER_REF_KEY/);
    vi.stubEnv('TICKER_REF_KEY', key);
    expect(tickerRef({ ticker: 'VTI' })).toBe(tickerRef({ ticker: 'VTI' }, key));
  });
});
