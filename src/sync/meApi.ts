// src/sync/meApi.ts — deleting the signed-in user's Drift profile
// (spec-account-linking §5.8; spec-households R8.4). Signed-in mode only.
//
// Blockers (households the user alone owns that have other members) are read
// and resolved as the user, through the RPCs that check the role; the delete
// itself is DELETE /api/v1/me.

import type { SupabaseClient } from '@supabase/supabase-js';
import { SyncApiError, toSyncError } from './api';
import { callServer } from './serverApi';

export interface BlockerMember {
  userId: string;
  role: 'owner' | 'editor' | 'viewer';
  displayName: string;
}

export interface DeletionBlocker {
  householdId: string;
  name: string;
  otherMembers: BlockerMember[];
}

async function rpc<T>(client: SupabaseClient, fn: string, args?: Record<string, unknown>): Promise<T> {
  let res: { data: unknown; error: unknown };
  try {
    res = await client.rpc(fn, args);
  } catch (err) {
    throw toSyncError(err);
  }
  if (res.error) throw toSyncError(res.error);
  return res.data as T;
}

/** Households the user must hand over or delete before deleting their profile. */
export async function fetchDeletionBlockers(client: SupabaseClient): Promise<DeletionBlocker[]> {
  type Raw = { household_id: string; name: string; other_members: { user_id: string; role: BlockerMember['role']; display_name: string }[] | null };
  const rows = await rpc<Raw[] | null>(client, 'deletion_blockers');
  return (rows ?? []).map(r => ({
    householdId: r.household_id,
    name: r.name,
    otherMembers: (r.other_members ?? []).map(m => ({ userId: m.user_id, role: m.role, displayName: m.display_name })),
  }));
}

/** Makes another member an owner, so the user can leave the household. */
export async function makeOwner(client: SupabaseClient, householdId: string, userId: string): Promise<void> {
  await rpc(client, 'set_member_role', { p_household_id: householdId, p_user_id: userId, p_role: 'owner' });
}

/** Deletes the household for every member. */
export async function deleteHousehold(client: SupabaseClient, householdId: string): Promise<void> {
  await rpc(client, 'delete_household', { p_household_id: householdId });
}

/** Deletes the Drift profile and all its data. `deletion_blocked` means a
 *  household still needs a new owner; re-read the blockers. */
export async function deleteProfile(client: SupabaseClient): Promise<void> {
  const res = await callServer(client, 'DELETE', 'me', { timeoutMs: 60_000 });
  if (res.ok !== true) throw new SyncApiError('unexpected_response', false);
}
