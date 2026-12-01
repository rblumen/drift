-- M4: enforce MFA in the database (#272; spec-account-linking §5.1, D5).
--
-- A user with a verified MFA factor (today: an authenticator app) must reach
-- aal2 before any of their data can be read or changed. A session at aal1
-- (password or sign-in link only) is a half-finished sign-in, whatever the
-- client does with it. Users with no verified factor keep working at aal1.
--
-- This follows Supabase's documented pattern for "enforce MFA for users who
-- have enrolled": a RESTRICTIVE policy on every table authenticated can reach,
-- ANDed with the existing permissive policies. Two parts:
--
--   1. Tables: <table>_require_mfa, restrictive, for all, to authenticated,
--      on each public table authenticated has a grant on (the list below is
--      the grant list in 20261128120400_grants.sql). Server-only tables have
--      no authenticated grants or policies and stay that way. Realtime
--      evaluates SELECT policies per subscriber, so an aal1 session of an
--      enrolled user receives no portfolio events either.
--   2. RPCs: security-definer functions bypass RLS, so the check also lives in
--      private.require_uid(), which every user RPC calls first (before any
--      argument is looked at). It raises 'mfa_required' (42501), in the same
--      stable-code style as 'not_authenticated' and 'forbidden'.
--      health_ping (anon keep-alive) reads no data and is left alone.
--
-- What a client sees at aal1 with a verified factor: reads return no rows
-- (no error), updates and deletes change 0 rows, inserts fail with 42501
-- (row-level security), and every RPC fails with 42501 'mfa_required'.
--
-- supabase/tests/04_require_aal2.sql checks the behaviour and that every
-- table authenticated can reach has the policy, so a new table can't skip it.
-- Re-runnable: create or replace, drop policy if exists.

-- ---------------------------------------------------------------------------
-- Helper
-- ---------------------------------------------------------------------------

-- True when this session may see the caller's data: the JWT is aal2, or the
-- caller has no verified factor (any factor type counts). Security definer
-- only to read auth.mfa_factors, and only the caller's own rows. A JWT with no
-- aal claim counts as aal1.
create or replace function private.mfa_satisfied()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select auth.jwt()) ->> 'aal', '') = 'aal2'
      or not exists (
        select 1
        from auth.mfa_factors f
        where f.user_id = (select auth.uid())
          and f.status = 'verified'
      );
$$;

-- New functions get EXECUTE for PUBLIC by default; take it back. Policies run
-- as the querying role, so authenticated needs EXECUTE (as for household_role).
revoke all on function private.mfa_satisfied() from public, anon, authenticated, service_role;
grant execute on function private.mfa_satisfied() to authenticated;

-- ---------------------------------------------------------------------------
-- RPCs: the caller's user ID, or 'not_authenticated' / 'mfa_required'
-- ---------------------------------------------------------------------------

-- Same signature and grants as before (create or replace keeps the ACL).
-- Called first by every user RPC in 20261128120300_rpcs.sql, so one check
-- covers all of them; 04_require_aal2.sql fails if a new security-definer RPC
-- granted to authenticated doesn't call it.
create or replace function private.require_uid()
returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '42501';
  end if;
  if not private.mfa_satisfied() then
    raise exception 'mfa_required' using errcode = '42501';
  end if;
  return v_uid;
end;
$$;

-- ---------------------------------------------------------------------------
-- Tables: one restrictive policy each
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
    execute format('drop policy if exists %I on public.%I', v_table || '_require_mfa', v_table);
    execute format(
      'create policy %I on public.%I as restrictive for all to authenticated '
      'using ((select private.mfa_satisfied())) '
      'with check ((select private.mfa_satisfied()))',
      v_table || '_require_mfa', v_table
    );
  end loop;
end
$$;
