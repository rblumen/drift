// Deleting a Drift user profile (spec-account-linking §5.8, §6.4 "Deletion", D18:
// "profile deletion" is on the secret key's list).
//
// deleteProfile(userId) runs, for a user ID that came from a verified token
// (DELETE /api/v1/me) or from deletion_requests (the daily retry), never from a
// request body:
//   1. record the request, so the daily job retries it if anything below fails;
//   2. SnapTrade first. Personal-key mode (§6.4): when the user is the key's
//      owner, delete every connection on the key (there is no SnapTrade user to
//      delete). Commercial mode (one SnapTrade user per Drift user) is M9's; a
//      stored `snaptrade_users` row can't be deleted yet, so it stops here;
//   3. prepare_profile_deletion: households where they are the only member, and
//      their waitlist rows. Refused while they are the only owner of a household
//      with other members (409 deletion_blocked);
//   4. delete the auth user, which cascades every remaining row, the deletion
//      request included.
// A failure at any step stops the later ones and leaves the request recorded
// with a fixed error code; nothing about the profile is deleted before
// SnapTrade succeeds. Every step is safe to repeat.
//
// Nothing here logs. Errors carry fixed codes only.

import type { SupabaseClient } from '@supabase/supabase-js';
import { dbError } from './dbError.js';
import { env } from './env.js';
import { HttpError } from './errors.js';
import { createSnapTradeApi, snaptradeMode, type SnapTradeApi, type SnapTradeMode } from './snaptrade.js';
import { supabaseAdmin } from './supabaseAdmin.js';

/** The secret-key database calls deletion makes, each bound to one user ID. */
export interface DeletionStore {
  /** Upserts the user's deletion request and stamps the attempt. */
  record(userId: string): Promise<void>;
  /** Notes a failed attempt with its fixed error code. */
  fail(userId: string, code: string): Promise<void>;
  /** True when the user has a Commercial-mode SnapTrade user (M9). */
  hasSnapTradeUser(userId: string): Promise<boolean>;
  /** prepare_profile_deletion; 409 deletion_blocked while they solely own a shared household. */
  prepare(userId: string): Promise<void>;
  /** Deletes the auth user (cascades). Already gone counts as done. */
  deleteAuthUser(userId: string): Promise<void>;
  /** Users with a recorded request, least recently tried first. */
  pending(limit: number): Promise<string[]>;
}

export interface DeletionDeps {
  mode(): SnapTradeMode | null;
  personalOwner(): string | undefined;
  api(): SnapTradeApi;
  store(): DeletionStore;
}

export interface DeletionResult {
  /** SnapTrade connections deleted (Personal-key owner only). */
  connectionsDeleted: number;
}

const CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** The fixed code to record for a failure. */
export function failureCode(err: unknown): string {
  return err instanceof HttpError && CODE.test(err.code) ? err.code : 'internal_error';
}

async function deleteAtSnapTrade(userId: string, deps: DeletionDeps, store: DeletionStore): Promise<number> {
  if (await store.hasSnapTradeUser(userId)) {
    // Commercial mode isn't built (M9, #286): deleting a SnapTrade user needs it.
    throw new HttpError(500, 'snaptrade_user_unsupported');
  }
  if (deps.mode() !== 'personal' || deps.personalOwner() !== userId) return 0;
  const api = deps.api();
  let deleted = 0;
  for (const c of await api.listConnections()) {
    if (typeof c?.id !== 'string' || c.id === '') continue;
    if (await api.deleteConnection(c.id)) deleted++;
  }
  return deleted;
}

/** Deletes the user's Drift profile and all their data. Throws an HttpError with
 *  a fixed code when a step fails; the request stays recorded for the retry. */
export async function deleteProfile(userId: string, deps: DeletionDeps): Promise<DeletionResult> {
  const store = deps.store();
  await store.record(userId);
  try {
    const connectionsDeleted = await deleteAtSnapTrade(userId, deps, store);
    await store.prepare(userId);
    await store.deleteAuthUser(userId);
    return { connectionsDeleted };
  } catch (err) {
    try {
      await store.fail(userId, failureCode(err));
    } catch {
      // The request row is already there; the retry still finds it.
    }
    throw err;
  }
}

/** The Supabase implementation, on the secret key. */
export function supabaseDeletionStore(client: SupabaseClient = supabaseAdmin()): DeletionStore {
  return {
    async record(userId) {
      const { error } = await client
        .from('deletion_requests')
        .upsert({ user_id: userId, last_attempt_at: new Date().toISOString() }, { onConflict: 'user_id' });
      if (error) throw dbError(error);
    },
    async fail(userId, code) {
      const { data, error } = await client
        .from('deletion_requests').select('attempts').eq('user_id', userId).maybeSingle();
      if (error) throw dbError(error);
      if (data === null) return; // Deleted after all (the auth user went).
      const attempts = Number((data as { attempts: number }).attempts) + 1;
      const res = await client
        .from('deletion_requests')
        .update({ attempts, last_error: CODE.test(code) ? code : 'internal_error' })
        .eq('user_id', userId);
      if (res.error) throw dbError(res.error);
    },
    async hasSnapTradeUser(userId) {
      const { data, error } = await client
        .from('snaptrade_users').select('user_id').eq('user_id', userId).maybeSingle();
      if (error) throw dbError(error);
      return data !== null;
    },
    async prepare(userId) {
      const { error } = await client.rpc('prepare_profile_deletion', { p_user_id: userId });
      if (error?.code === 'P0001' && error.message === 'deletion_blocked') {
        throw new HttpError(409, 'deletion_blocked');
      }
      if (error) throw dbError(error);
    },
    async deleteAuthUser(userId) {
      const { error } = await client.auth.admin.deleteUser(userId);
      if (!error) return;
      const status = (error as { status?: number }).status;
      if (status === 404) return; // Already gone.
      throw new HttpError(503, 'auth_unavailable');
    },
    async pending(limit) {
      const { data, error } = await client
        .from('deletion_requests')
        .select('user_id')
        .order('last_attempt_at', { ascending: true, nullsFirst: true })
        .limit(limit);
      if (error) throw dbError(error);
      return ((data ?? []) as { user_id: string }[]).map(r => r.user_id);
    },
  };
}

export const defaultDeletionDeps: DeletionDeps = {
  mode: () => snaptradeMode(),
  personalOwner: () => env.snaptradePersonalOwner(),
  api: () => createSnapTradeApi(),
  store: () => supabaseDeletionStore(),
};
