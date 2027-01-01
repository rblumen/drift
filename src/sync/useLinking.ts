// src/sync/useLinking.ts — actions and data for the Linked accounts screen
// (spec-account-linking §5.5). Does nothing for guests and in demo mode, or before
// the signed-in portfolio is found. Where the server says linking isn't available
// (previews, anyone but the alpha's owner), `available` stays false.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Position } from '../engine/types';
import type { AppState } from '../ingest/schema';
import { toSyncError } from './api';
import { withErrorRef } from '../support/diagnostics';
import {
  assignAccount, connectUrl, fetchOwnAccounts, listConnections, removeConnection, syncNow, unassignAccount,
  type Connection, type OwnAccount,
} from './linkedApi';
import { readLastAutoSync, writeLastAutoSync } from './linkedMeta';
import {
  autoSyncDue, errorText, mapState, runText, unlinkState, type MapTarget, type UnlinkMode,
} from './linkedRules';
import { getSupabase } from './supabaseClient';
import type { LinkedState } from './useLinkedData';

export type LinkingMessage = { text: string; tone: 'ok' | 'warn' };

export interface Linking {
  available: boolean;
  connections: Connection[];
  accounts: OwnAccount[];
  /** The action running, if any. */
  busy: string | null;
  message: LinkingMessage | null;
  connect: (reconnect?: string) => Promise<void>;
  sync: () => Promise<void>;
  /** Use a linked account in this portfolio, feeding `target`. */
  use: (account: { id: string; portfolioId: string | null }, target: MapTarget) => Promise<boolean>;
  /** Unlink Drift accounts: every linked account feeding them. */
  unlink: (driftIds: string[], mode: UnlinkMode) => Promise<boolean>;
  /** Stop using a linked account that feeds nothing. */
  stopUsing: (linkedAccountId: string) => Promise<boolean>;
  /** Remove a connection at SnapTrade, unlinking what it feeds first. */
  remove: (connectionId: string, driftIds: string[], mode: UnlinkMode) => Promise<boolean>;
}

interface Options {
  userId: string | null;
  portfolioId: string | null;
  householdId: string | null;
  linked: LinkedState;
  /** What each account shows, for "keep last snapshot". */
  shown: Position[];
  autoSync: boolean;
  /** Back from the connection portal: sync once. */
  returned: boolean;
  saveMapped: (build: (state: AppState) => AppState, mappings: Record<string, string | null>) => Promise<void>;
}

const REMOVED_TEXT = 'Connection removed. SnapTrade can take up to a day to delete it: wait before linking the same brokerage again.';

/** A failure after part of an action was done: says what was done. */
class PartlyDone extends Error {
  constructor(readonly text: string) { super('partly_done'); }
}

/** Unlinked here, but the connection is still live at SnapTrade (#314). */
export function removeFailedText(code: string): string {
  return `The accounts were unlinked, but the connection wasn't removed: Drift can still read it. ${errorText(code)} Press Remove again to finish.`;
}

export function useLinking(o: Options): Linking {
  const { userId, portfolioId, householdId } = o;
  const [available, setAvailable] = useState(false);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [accounts, setAccounts] = useState<OwnAccount[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<Linking['message']>(null);
  const latest = useRef(o);
  latest.current = o;
  const busyRef = useRef(false);
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  const scope = `${userId}:${portfolioId}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const load = useCallback(async (client: SupabaseClient): Promise<OwnAccount[] | null> => {
    const { userId, householdId } = latest.current;
    if (userId === null || householdId === null) return null;
    const at = scopeRef.current;
    const [list, own] = await Promise.all([listConnections(client), fetchOwnAccounts(client, userId, householdId)]);
    if (at !== scopeRef.current) return null;
    setConnections(list);
    setAccounts(own);
    setAvailable(true);
    return own;
  }, []);

  const done = useCallback(async (client: SupabaseClient) => {
    // The action itself is over: a failed reload keeps what was listed.
    await Promise.allSettled([load(client), latest.current.linked.refresh()]);
  }, [load]);

  /** One action at a time. True when it finished. Text alone is good news; a
   *  message carries its own tone. */
  const act = useCallback(async (
    what: string, fn: (client: SupabaseClient) => Promise<string | LinkingMessage | null>,
  ): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    const at = scopeRef.current;
    setBusy(what);
    setMessage(null);
    try {
      const said = await fn(await getSupabase());
      if (said !== null && at === scopeRef.current) setMessage(typeof said === 'string' ? { text: said, tone: 'ok' } : said);
      return true;
    } catch (err) {
      const text = err instanceof PartlyDone ? err.text : withErrorRef(errorText(toSyncError(err).code), err);
      if (at === scopeRef.current) setMessage({ text, tone: 'warn' });
      return false;
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }, []);

  const runSync = useCallback((trigger: 'manual' | 'auto_on_open') => act('sync', async client => {
    let run;
    try {
      ({ run } = await syncNow(client, trigger, latest.current.portfolioId ?? undefined));
    } catch (err) {
      // The server synced recently (another tab or device): nothing to say about
      // a sync the user didn't ask for.
      if (trigger === 'auto_on_open' && toSyncError(err).code === 'sync_cooldown') return null;
      throw err;
    }
    await done(client);
    // A partial or failed run is not a success (#315).
    return { text: runText(run), tone: run.status === 'ok' ? 'ok' : 'warn' } satisfies LinkingMessage;
  }), [act, done]);

  // First load, then one sync if it is due (or the portal just sent us back).
  const returnedUsed = useRef(false);
  useEffect(() => {
    setAvailable(false);
    setConnections([]);
    setAccounts([]);
    setMessage(null);
    if (userId === null || portfolioId === null || householdId === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const own = await load(await getSupabase());
        if (cancelled || !own) return;
        if (latest.current.returned && !returnedUsed.current) {
          returnedUsed.current = true;
          await runSync('manual');
        } else if (latest.current.autoSync
          && autoSyncDue(own.map(a => a.lastSyncedAt), readLastAutoSync(userId), Date.now())) {
          // Stamped first, so another tab opening now doesn't sync too; put back
          // when the sync didn't run (offline, a server error, another action
          // busy), so the next open tries again instead of an hour later (#336).
          const before = readLastAutoSync(userId);
          writeLastAutoSync(userId, Date.now());
          if (!(await runSync('auto_on_open'))) writeLastAutoSync(userId, before);
        }
      } catch {
        // Not available here, or unreachable: the screen stays hidden. Stored synced
        // holdings load on their own (useLinkedData).
      }
    })();
    return () => { cancelled = true; };
  }, [userId, portfolioId, householdId, load, runSync]);

  /** Save the portfolio with these Drift accounts unlinked; what fed them, for unassigning. */
  async function saveUnlinked(driftIds: string[], mode: UnlinkMode, connectionId?: string): Promise<string[]> {
    const { shown, saveMapped, linked } = latest.current;
    const fed = (linked.data?.accounts ?? []).filter(a => a.accountId !== null && driftIds.includes(a.accountId));
    // Removing a connection unlinks only its own accounts.
    const mine = new Set(accountsRef.current.filter(a => a.loginId === connectionId).map(a => a.id));
    const ids = fed.filter(a => connectionId === undefined || mine.has(a.id)).map(a => a.id);
    // A Drift account another connection still feeds stays linked, as it is.
    const set = new Set(driftIds.filter(d => fed.every(a => a.accountId !== d || ids.includes(a.id))));
    await saveMapped(s => unlinkState(s, set, shown, mode), Object.fromEntries(ids.map(id => [id, null])));
    return ids;
  }

  return {
    available, connections, accounts, busy, message,
    connect: async reconnect => {
      await act('connect', async client => {
        window.location.assign(await connectUrl(client, reconnect));
        return null;
      });
    },
    sync: async () => { await runSync('manual'); },
    use: (account, target) => act('use', async client => {
      try {
        if (account.portfolioId === null) await assignAccount(client, account.id, latest.current.portfolioId!);
        await latest.current.saveMapped(s => mapState(s, target), { [account.id]: target.accountId });
      } finally {
        await done(client);
      }
      return 'Account linked.';
    }),
    unlink: (driftIds, mode) => act('unlink', async client => {
      try {
        const ids = await saveUnlinked(driftIds, mode);
        for (const id of ids) await unassignAccount(client, id, latest.current.householdId!);
      } finally {
        await done(client);
      }
      return mode === 'keep' ? 'Unlinked. The last positions are yours to edit.' : 'Unlinked and removed.';
    }),
    stopUsing: id => act('unlink', async client => {
      await unassignAccount(client, id, latest.current.householdId!);
      await done(client);
      return null;
    }),
    remove: (connectionId, driftIds, mode) => act('remove', async client => {
      try {
        // Unlink first: deleting the connection deletes its synced holdings, which
        // "keep last snapshot" needs. A delete that fails then must say that the
        // accounts are already unlinked (#314). Removing again is safe.
        const unlinked = driftIds.length > 0 && (await saveUnlinked(driftIds, mode, connectionId)).length > 0;
        try {
          await removeConnection(client, connectionId);
        } catch (err) {
          if (unlinked) throw new PartlyDone(withErrorRef(removeFailedText(toSyncError(err).code), err));
          throw err;
        }
      } finally {
        await done(client);
      }
      return REMOVED_TEXT;
    }),
  };
}
