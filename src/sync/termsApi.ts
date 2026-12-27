// The signed-in user's accepted terms version (spec §5.11, #460). Own row only,
// through RLS; the database stamps terms_accepted_at when terms_version changes.
import type { SupabaseClient } from '@supabase/supabase-js';

export async function fetchAcceptedTerms(client: SupabaseClient, userId: string): Promise<string | null> {
  const { data, error } = await client.from('profiles').select('terms_version').eq('id', userId).maybeSingle();
  if (error) throw new Error(error.code || 'profile_read_failed');
  return (data?.terms_version as string | null | undefined) ?? null;
}

export async function acceptTerms(client: SupabaseClient, userId: string, version: string): Promise<void> {
  const { error } = await client.from('profiles').update({ terms_version: version }).eq('id', userId);
  if (error) throw new Error(error.code || 'profile_update_failed');
}
