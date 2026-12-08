// @vitest-environment jsdom
// What clearAccountData removes when a signed-in session ends (#318).
// Synthetic data only.

import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_APP_STATE, loadState, saveBackup, saveState, savePinnedBackup } from '../store';
import { clearAccountData, hasAccountData } from './localData';
import { readLastAutoSync, readLinkedIds, writeLastAutoSync, writeLinkedIds } from './linkedMeta';
import { writeSyncMeta } from './syncMeta';

const PORTFOLIO = { ...DEFAULT_APP_STATE, freeCash: 123 };

beforeEach(() => localStorage.clear());

describe('clearAccountData', () => {
  it("with a signed-in user's copy here: removes the portfolio, backups, sidecar and linking keys", () => {
    saveState(PORTFOLIO);
    saveBackup(PORTFOLIO);
    savePinnedBackup(PORTFOLIO);
    writeSyncMeta({ userId: 'user-1', portfolioId: 'p1', revision: 2, base: PORTFOLIO });
    writeLinkedIds(['acct-1']);
    writeLastAutoSync('user-1', 1_000);
    expect(hasAccountData()).toBe(true);

    clearAccountData();
    expect(hasAccountData()).toBe(false);
    expect(loadState()).toBeNull();
    expect(readLinkedIds()).toEqual([]);
    expect(readLastAutoSync('user-1')).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it("with no copy of an account here: keeps a guest's own portfolio and backups", () => {
    saveState(PORTFOLIO);
    saveBackup(PORTFOLIO);
    writeLinkedIds(['acct-1']);
    expect(hasAccountData()).toBe(false);

    clearAccountData();
    expect(loadState()?.state).toEqual(PORTFOLIO);
    expect(readLinkedIds()).toEqual([]);
  });

  it('removes the auto-sync time of every user, and the key used before it was per user', () => {
    writeLastAutoSync('user-1', 1_000);
    writeLastAutoSync('user-2', 2_000);
    localStorage.setItem('drift-last-autosync-v1', '3000');
    clearAccountData();
    expect(localStorage.length).toBe(0);
  });
});

describe('auto-sync time', () => {
  it('is kept per user: another user on this browser starts from scratch', () => {
    writeLastAutoSync('user-1', 1_000);
    expect(readLastAutoSync('user-1')).toBe(1_000);
    expect(readLastAutoSync('user-2')).toBeNull();
  });
});
