-- Signed-out and revoked sessions lose access at once, not when their access
-- token expires (security audit S5; spec-account-linking §8, D17).
--
-- Access tokens are checked for signature, issuer, audience and expiry (by
-- PostgREST, and by api/_lib/auth.ts). None of that notices that the token's
-- session has ended: signing out deletes the row in auth.sessions, but the
-- token kept working for up to an hour. Supabase access tokens carry the
-- session's ID in the `session_id` claim, so the database now also requires
-- that claim to name a row of auth.sessions belonging to the caller.
--
--   1. private.session_live(): that check. Security definer only to read
--      auth.sessions, and only the caller's own session row, looked up by
--      primary key. A user JWT with no session_id (or one that isn't a UUID,
--      or names another user's session) fails closed.
--   2. private.require_uid(): every user RPC and public.require_session() (the
--      linking routes' check) call it first, so all of them now refuse a dead
--      session with 'not_authenticated' (42501), the code they already raise
--      for a missing user. The API maps it to 401 (api/_lib/dbError.ts).
--   3. Tables: <table>_require_session, restrictive, for all, to
--      authenticated, on the same 15 tables as <table>_require_mfa
--      (20261130120000_require_aal2.sql). Direct reads through PostgREST, and
--      Realtime's per-subscriber SELECT check, see no rows for a dead session.
--
-- Unchanged: service_role bypasses RLS and never calls require_uid (its writes
-- take p_user_id from a verified token), so it needs no session. Contexts with
-- no JWT at all (cron, admin scripts as postgres) get no user from auth.uid()
-- and behave as before. health_ping (anon keep-alive) reads no data.
--
-- What a client with a dead session sees: reads return no rows, updates and
-- deletes change 0 rows, inserts fail with 42501 (row-level security), and every
-- RPC fails with 42501 'not_authenticated'. Session expiry by Auth's time-box or
-- inactivity settings (auth.sessions.not_after) is not checked here: Auth stops
-- refreshing such sessions and their tokens run out on their own.
--
-- supabase/tests/06_require_live_session.sql checks the behaviour and that every
-- table authenticated can reach has the policy. Re-runnable.

-- ---------------------------------------------------------------------------
-- Helper
-- ---------------------------------------------------------------------------

-- True when the JWT's session still exists and is the caller's. auth.sessions.id
-- is its primary key, so this is one index lookup. The UUID shape is checked
-- before the cast so a malformed claim returns false instead of raising 22P02.
create or replace function private.session_live()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_sid text := (select auth.jwt()) ->> 'session_id';
begin
  if v_uid is null or v_sid is null
     or v_sid !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    return false;
  end if;
  return exists (
    select 1
    from auth.sessions s
    where s.id = v_sid::uuid
      and s.user_id = v_uid
  );
end;
$$;

-- New functions get EXECUTE for PUBLIC by default; take it back. Policies run
-- as the querying role, so authenticated needs EXECUTE (as for mfa_satisfied).
revoke all on function private.session_live() from public, anon, authenticated, service_role;
grant execute on function private.session_live() to authenticated;

-- ---------------------------------------------------------------------------
-- RPCs: the caller's user ID, or 'not_authenticated' / 'mfa_required'
-- ---------------------------------------------------------------------------

-- Same signature, volatility and grants as before (create or replace keeps the
-- ACL: only the owner, so only security-definer callers, can execute it).
create or replace function private.require_uid()
returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or not private.session_live() then
    raise exception 'not_authenticated' using errcode = '42501';
  end if;
  if not private.mfa_satisfied() then
    raise exception 'mfa_required' using errcode = '42501';
  end if;
  return v_uid;
end;
$$;

-- ---------------------------------------------------------------------------
-- Tables: one restrictive policy each (the list in 20261130120000_require_aal2)
-- ---------------------------------------------------------------------------
do $$
declare
  v_table text;
begin
  foreach v_table in array array[
    'households',
    'household_members',
    'profiles',
    'household_people',
    'household_events',
    'portfolios',
    'brokerage_logins',
    'linked_accounts',
    'account_assignments',
    'account_duplicates',
    'holdings',
    'sync_runs',
    'portfolio_snapshots',
    'alert_checks',
    'referral_codes'
  ] loop
    execute format('drop policy if exists %I on public.%I', v_table || '_require_session', v_table);
    execute format(
      'create policy %I on public.%I as restrictive for all to authenticated '
      'using ((select private.session_live())) '
      'with check ((select private.session_live()))',
      v_table || '_require_session', v_table
    );
  end loop;
end
$$;
