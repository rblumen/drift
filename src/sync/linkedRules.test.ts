// Synthetic data only.
import { describe, expect, it } from 'vitest';
import { DEFAULT_APP_STATE } from '../store';
import type { AppState } from '../ingest/schema';
import type { AssignedAccount, SyncRunResult } from './linkedApi';
import {
  accountLabel, ageDays, autoSyncDue, errorText, isStale, mapState, resultNotices, runText, suggestedType, syncedText, unlinkState,
} from './linkedRules';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-10T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const state: AppState = {
  ...DEFAULT_APP_STATE,
  accounts: [
    { id: 'roth', name: 'Roth', institution: 'X', type: 'ROTH_IRA' },
    { id: 'b', name: 'B', institution: 'X', type: 'TAXABLE' },
  ],
  positions: [
    { accountId: 'roth', ticker: 'VTI', marketValue: 1, locked: true },
    { accountId: 'b', ticker: 'BND', marketValue: 2 },
  ],
  linkedPositionOverrides: { 'roth:X': { locked: true }, 'b:Y': { locked: true } },
};

describe('labels and suggestions', () => {
  it('labels an account by what is known', () => {
    expect(accountLabel({ institution: 'Example', name: 'IRA', mask: '1234' })).toBe('Example IRA ••1234');
    expect(accountLabel({ institution: 'Example', name: null, mask: null })).toBe('Example');
  });

  it.each([
    ['401K', null, 'FOUR_OH_ONE_K'], ['401(k)', null, 'FOUR_OH_ONE_K'], ['x', 'My Roth IRA', 'ROTH_IRA'],
    ['investmentAccount', 'Individual', 'TAXABLE'], [null, null, null], ['x', 'Roth 401(k)', null],
    ['401K', 'Roth 401(k)', null], ['investmentAccount', 'Rollover IRA', 'TRADITIONAL_IRA'], ['x', 'Account 7', null],
    // The aggregator's type outranks the name the owner gave the account (PR 386 review).
    ['IRA', 'Individual', 'TRADITIONAL_IRA'], ['ROTH', 'Joint', 'ROTH_IRA'], ['HSA', 'Brokerage', 'HSA'],
    ['ROTH_401K', 'Savings', null], ['401K', 'Roth savings', null],
  ])('%s / %s suggests %s', (accountType, name, want) => {
    expect(suggestedType({ accountType, name })).toBe(want);
  });

  it('stale after 4 days, by the data time', () => {
    expect(isStale(ago(4 * DAY - 1), NOW)).toBe(false);
    expect(isStale(ago(4 * DAY + 1), NOW)).toBe(true);
    expect(isStale(null, NOW)).toBe(false);
    expect(syncedText(null, NOW)).toBe('Not read yet');
    expect(syncedText(ago(DAY / 2), NOW)).toBe('Synced within a day');
    expect(syncedText(ago(1.5 * DAY), NOW)).toBe('Last synced 1 day ago');
    expect(ageDays('x', NOW)).toBeNull();
  });
});

describe('autoSyncDue', () => {
  const H = 3_600_000;
  it.each([
    [[], null, false],
    [[ago(1 * H)], null, false],
    [[ago(1 * H), ago(13 * H)], null, true],
    [[null], null, true],
    [['x'], null, true],
    [[ago(13 * H)], NOW - 0.5 * H, false],
    [[ago(13 * H)], NOW - 2 * H, true],
    [[ago(13 * H)], NOW + 5 * H, true], // the clock moved back
  ])('%j, last auto %s: %s', (times, last, want) => {
    expect(autoSyncDue(times, last, NOW)).toBe(want);
  });
});

describe('resultNotices', () => {
  const acct = (o: Partial<AssignedAccount>): AssignedAccount => ({
    id: 'l', accountId: 'roth', institution: 'Example', name: null, accountType: null, mask: null,
    lastSyncedAt: ago(DAY), holdingsComplete: true, ...o,
  });
  const run = (a: AssignedAccount[], synced = ['roth']) =>
    resultNotices({ accounts: a, holdings: [] }, new Set(['roth', 'b']), new Set(synced), NOW);

  it('nothing to say when all is well', () => expect(run([acct({})])).toEqual([]));
  it.each([
    [acct({ accountId: null }), /^Not matched/], [acct({ accountId: 'deleted' }), /^Not matched/],
    [acct({ lastSyncedAt: null }), /^Not read yet/], [acct({ holdingsComplete: false }), /totals may be off/],
    [acct({ lastSyncedAt: ago(7 * DAY + 1) }), /over 7 days/],
  ])('warns for %j', (a, text) => {
    const out = run([a]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(text);
  });
  it('not at 7 days', () => expect(run([acct({ lastSyncedAt: ago(7 * DAY) })])).toEqual([]));
  it('an account showing your newer rows is neither stale nor incomplete', () => {
    expect(run([acct({ holdingsComplete: false, lastSyncedAt: ago(30 * DAY) })], [])).toEqual([]);
  });
});

describe('mapState', () => {
  it('replaces manual rows whatever their dates, keeping locks; twice is the same', () => {
    const next = mapState(state, { kind: 'existing', accountId: 'roth' });
    expect(next.positions.map(p => p.accountId)).toEqual(['b']);
    expect(next.linkedPositionOverrides).toMatchObject({ 'roth:VTI': { locked: true }, 'roth:X': { locked: true } });
    expect(mapState(next, { kind: 'existing', accountId: 'roth' })).toEqual(next);
  });
  it('creates a new account once', () => {
    const target = { kind: 'new' as const, accountId: 'n', name: 'N', institution: 'X', type: 'HSA' as const };
    const next = mapState(state, target);
    expect(next.accounts.at(-1)).toEqual({ id: 'n', name: 'N', institution: 'X', type: 'HSA' });
    expect(mapState(next, target)).toEqual(next);
  });
});

describe('unlinkState', () => {
  const shown = [{ accountId: 'roth', ticker: 'VOO', marketValue: 9, locked: true }, { accountId: 'b', ticker: 'BND', marketValue: 2 }];
  it('keep: what is shown becomes the rows; twice is the same', () => {
    const next = unlinkState(state, new Set(['roth']), shown, 'keep');
    expect(next.positions).toEqual([state.positions[1], shown[0]]);
    expect(next.accounts).toEqual(state.accounts);
    expect(unlinkState(next, new Set(['roth']), shown, 'keep')).toEqual(next);
  });
  it('remove: account, rows and locks go; others stay', () => {
    const next = unlinkState(state, new Set(['roth']), shown, 'remove');
    expect([next.accounts.map(a => a.id), next.positions.map(p => p.accountId), Object.keys(next.linkedPositionOverrides)])
      .toEqual([['b'], ['b'], ['b:Y']]);
  });
});

describe('messages', () => {
  const run = (o: Partial<SyncRunResult>): SyncRunResult => ({
    id: 1, status: 'ok', error_code: null, accounts_total: 2, accounts_synced: 2, accounts_deferred: 0, accounts_incomplete: 0, ...o,
  });
  it('says what a run did, and why when something is off', () => {
    expect(runText(run({}))).toBe('Synced 2 of 2 accounts.');
    expect(runText(run({ status: 'partial', error_code: 'positions_skipped' }))).toMatch(/left out/);
    expect(runText(run({ status: 'error', error_code: 'new_code', accounts_synced: 0 }))).toBe('Synced 0 of 2 accounts. Try again.');
    // Finished, but a connection needs attention.
    expect(runText(run({ error_code: 'needs_reauth' }))).toMatch(/reconnected/);
  });
  it('says to wait for the server\'s limits', () => {
    expect(errorText('sync_cooldown')).toBe('You synced a moment ago. Try again in a minute.');
    expect(errorText('rate_limited')).toBe('Too many requests. Wait a few minutes and try again.');
  });

  it('never shows raw text for an unknown error', () => expect(errorText('x_y')).toBe('Something went wrong (x_y). Try again.'));
  it('a signed-out or revoked session asks to sign in again, not to retry', () => {
    expect(errorText('session_ended')).toBe("You've been signed out. Sign in again.");
    expect(errorText('not_authenticated')).toBe("You've been signed out. Sign in again.");
  });
});
