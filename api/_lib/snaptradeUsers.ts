// SnapTrade credentials per linking Drift user (spec-account-linking §4.2
// "Server-only tables", §6.4, D10, D18).
//
// Personal mode (alpha and beta): the key is the SnapTrade user, so there are no
// credentials and no `snaptrade_users` row.
// Commercial mode (M9): one SnapTrade user per Drift user, registered on first
// connect. `userSecret` is stored encrypted with the TOKEN_ENC_KEYS keyring,
// bound to the Drift user ID (AAD) so a ciphertext can't be moved to another
// row. `snaptrade_users` has no policies, so this needs the secret key (D18:
// the table is on the list); the file is in the supabaseAdmin allowlist.

import { randomUUID } from 'node:crypto';
import { decrypt, encrypt } from './crypto.js';
import { HttpError } from './errors.js';
import type { SnapTradeApi, SnapTradeCreds, SnapTradeMode } from './snaptrade.js';
import { supabaseAdmin } from './supabaseAdmin.js';

export interface SnapTradeUserRow {
  snaptrade_user_id: string;
  user_secret_enc: string;
}

/** Storage for `snaptrade_users`, injectable for tests. */
export interface SnapTradeUserStore {
  get(userId: string): Promise<SnapTradeUserRow | null>;
  /** Insert; resolves false if a row already exists (a concurrent connect won). */
  insert(userId: string, row: SnapTradeUserRow): Promise<boolean>;
  touch(userId: string): Promise<void>;
}

export const adminSnapTradeUserStore: SnapTradeUserStore = {
  async get(userId) {
    const { data, error } = await supabaseAdmin()
      .from('snaptrade_users')
      .select('snaptrade_user_id, user_secret_enc')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw new HttpError(503, 'db_unavailable');
    return (data as SnapTradeUserRow | null) ?? null;
  },
  async insert(userId, row) {
    const { error } = await supabaseAdmin()
      .from('snaptrade_users')
      .insert({ user_id: userId, ...row });
    if (error?.code === '23505') return false;
    if (error) throw new HttpError(503, 'db_unavailable');
    return true;
  },
  async touch(userId) {
    const { error } = await supabaseAdmin()
      .from('snaptrade_users')
      .update({ last_active_at: new Date().toISOString() })
      .eq('user_id', userId);
    if (error) throw new HttpError(503, 'db_unavailable');
  },
};

export interface CredsOptions {
  /** Register a SnapTrade user when there is none (connect only). */
  create?: boolean;
  store?: SnapTradeUserStore;
  encryptSecret?: (plaintext: string, aad: string) => string;
  decryptSecret?: (payload: string, aad: string) => string;
}

/**
 * The caller's SnapTrade credentials for this mode. Personal: null. Commercial:
 * the stored user, or (with `create`) a newly registered one; without `create`
 * and with no row, 409 snaptrade_not_connected.
 */
export async function snapTradeCreds(
  mode: SnapTradeMode,
  userId: string,
  api: SnapTradeApi,
  opts: CredsOptions = {},
): Promise<SnapTradeCreds> {
  if (mode === 'personal') return null;
  const store = opts.store ?? adminSnapTradeUserStore;
  const enc = opts.encryptSecret ?? ((p, aad) => encrypt(p, undefined, aad));
  const dec = opts.decryptSecret ?? ((p, aad) => decrypt(p, undefined, aad));

  let row = await store.get(userId);
  if (row === null) {
    if (!opts.create) throw new HttpError(409, 'snaptrade_not_connected');
    // Random, never derived from the email or the Drift user ID (§4.2).
    const registered = await api.registerUser(`drift-${randomUUID()}`);
    const candidate = {
      snaptrade_user_id: registered.userId,
      user_secret_enc: enc(registered.userSecret, userId),
    };
    if (await store.insert(userId, candidate)) {
      row = candidate;
    } else {
      // A concurrent connect registered first; use its row. The SnapTrade user
      // registered here is left unused, and the inactive-user report (M6) finds it.
      row = await store.get(userId);
      if (row === null) throw new HttpError(503, 'db_unavailable');
    }
  } else {
    await store.touch(userId);
  }
  return { userId: row.snaptrade_user_id, userSecret: dec(row.user_secret_enc, userId) };
}
