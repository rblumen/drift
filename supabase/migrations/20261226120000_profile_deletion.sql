-- Deleting a Drift user profile (spec-account-linking §5.8, §6 `DELETE /me`,
-- §6.4 "Deletion", D18; spec-households R8.4).
--
-- DELETE /api/v1/me runs, for the verified caller:
--   1. record a deletion request (deletion_requests), so a daily job can retry it;
--   2. SnapTrade: in Personal-key mode, the key owner's connections;
--   3. prepare_profile_deletion(): households where the caller is the only
--      member, and the caller's waitlist rows;
--   4. delete the auth user (Supabase Auth admin API), which cascades every
--      remaining row: memberships (so linked accounts leave every portfolio),
--      linked accounts, holdings, sync runs, alerts, problem reports, and the
--      deletion request itself.
-- If a step fails, the later ones don't run and the request stays recorded,
-- so the user can retry and the daily job does too. Each step is idempotent.
--
-- Additive only: a new table and a new function. Nothing live depends on them
-- until the route ships; until this migration is applied the route answers
-- 503 db_unavailable and deletes nothing.
--
-- migration-safety: allow revoke: the revokes apply only to the table and function created here, which no deployed code uses yet; they narrow default grants, not a privilege any live code holds.

-- ---------------------------------------------------------------------------
-- deletion_requests (server-only: RLS on, no policies, service_role only)
-- ---------------------------------------------------------------------------
create table public.deletion_requests (
  user_id uuid primary key references auth.users (id) on delete cascade,
  requested_at timestamptz not null default now(),
  attempts integer not null default 0 check (attempts >= 0),
  last_attempt_at timestamptz,
  -- A fixed code (snaptrade_unavailable, deletion_blocked, ...), never free text.
  last_error text check (last_error is null or last_error ~ '^[a-z][a-z0-9_]{0,63}$')
);
create index deletion_requests_last_attempt_idx on public.deletion_requests (last_attempt_at nulls first);
alter table public.deletion_requests enable row level security;

revoke all on public.deletion_requests from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.deletion_requests to service_role;

-- ---------------------------------------------------------------------------
-- prepare_profile_deletion: step 3. Server only (secret key, D18); the user ID
-- comes from the verified token or from deletion_requests, never a request body.
--
-- Refuses with 'deletion_blocked' while the user is the only owner of a
-- household that has other members (deletion_blockers, R8.4): the user hands
-- over ownership or deletes that household first. Checked here as well as in
-- the route, under the household locks, so a member who joins in between
-- can't be left in an ownerless household.
-- ---------------------------------------------------------------------------
create function public.prepare_profile_deletion(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_households integer := 0;
  v_waitlist integer := 0;
  v_email text;
begin
  if p_user_id is null then
    raise exception 'invalid_user' using errcode = '22023';
  end if;

  -- Lock the user's households, in a fixed order, as the membership triggers do.
  perform 1 from public.households h
  where h.id in (select m.household_id from public.household_members m where m.user_id = p_user_id)
  order by h.id
  for update;

  if exists (
    select 1
    from public.household_members me
    where me.user_id = p_user_id and me.role = 'owner'
      and exists (select 1 from public.household_members m
                  where m.household_id = me.household_id and m.user_id <> p_user_id)
      and not exists (select 1 from public.household_members m
                      where m.household_id = me.household_id and m.role = 'owner' and m.user_id <> p_user_id)
  ) then
    raise exception 'deletion_blocked' using errcode = 'P0001';
  end if;

  -- Households where the user is the only member go with them (§5.8 step 3).
  -- Cascades their portfolios, assignments, snapshots, alerts, people, invites, events.
  with gone as (
    delete from public.households h
    where h.id in (select m.household_id from public.household_members m where m.user_id = p_user_id)
      and not exists (select 1 from public.household_members m
                      where m.household_id = h.id and m.user_id <> p_user_id)
    returning 1
  )
  select count(*) into v_households from gone;

  -- Waitlist rows are "all my data" too: by user, and by the account's email
  -- (an entry made before signing up has no user_id).
  select u.email into v_email from auth.users u where u.id = p_user_id;
  with gone as (
    delete from public.waitlist w
    where w.user_id = p_user_id
       or (v_email is not null and w.email = v_email::extensions.citext)
    returning 1
  )
  select count(*) into v_waitlist from gone;

  return jsonb_build_object('households_deleted', v_households, 'waitlist_deleted', v_waitlist);
end;
$$;

revoke all on function public.prepare_profile_deletion(uuid) from public, anon, authenticated, service_role;
grant execute on function public.prepare_profile_deletion(uuid) to service_role;
