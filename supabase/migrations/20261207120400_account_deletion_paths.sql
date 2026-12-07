-- Deleting a Drift user who is the only owner of a shared household
-- (spec-households R1.3, R8.3; spec-account-linking §5.8). Policy decided
-- 2026-12-07, recorded in spec-households R8.4.
--
-- `delete from auth.users` cascades to household_members, and
-- private.protect_last_owner raises 'last_owner' when the user is the only
-- owner of a household that still has other members, so the whole deletion
-- fails. That stays: the cascade never transfers ownership or deletes a shared
-- household on its own. The delete-profile flow instead:
--   1. calls deletion_blockers() to warn the user, per household, that deleting
--      their profile deletes that household for everyone;
--   2. for each, lets the user choose either
--        a. set_member_role(household, member, 'owner') to hand over ownership
--           (the user can then be deleted and the household keeps going), or
--        b. delete_household(household), which deletes it for all members;
--   3. then deletes the auth user, which now succeeds.
--
-- All three functions take the caller from auth.uid() (private.require_uid,
-- which also enforces MFA). Role changes and household deletion are owner-only
-- (R1.2), and the membership triggers lock the household, so they serialize
-- with other membership changes.

-- ---------------------------------------------------------------------------
-- deletion_blockers: households whose only owner is the caller and that have
-- other members. other_members lists them (user_id, role, display_name), as
-- the caller already sees them in household_members (R1.4), so the flow can
-- offer transfer targets.
-- ---------------------------------------------------------------------------
create function public.deletion_blockers()
returns table (household_id uuid, name text, other_members jsonb)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_uid uuid := private.require_uid();
begin
  return query
    select h.id,
           h.name,
           (select jsonb_agg(
                     jsonb_build_object('user_id', m.user_id, 'role', m.role, 'display_name', m.display_name)
                     order by m.display_name, m.user_id)
            from public.household_members m
            where m.household_id = h.id and m.user_id <> v_uid)
    from public.households h
    join public.household_members me
      on me.household_id = h.id and me.user_id = v_uid and me.role = 'owner'
    where exists (
            select 1 from public.household_members m
            where m.household_id = h.id and m.user_id <> v_uid)
      and not exists (
            select 1 from public.household_members m
            where m.household_id = h.id and m.role = 'owner' and m.user_id <> v_uid)
    order by h.name, h.id;
end;
$$;

-- ---------------------------------------------------------------------------
-- set_member_role: owner only. 'last_owner' (from the trigger) if it would
-- leave the household without an owner; 'not_a_member' if p_user_id isn't one.
-- ---------------------------------------------------------------------------
create function public.set_member_role(p_household_id uuid, p_user_id uuid, p_role text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
begin
  perform private.require_role(p_household_id, 'owner');
  if p_role is null or p_role not in ('owner', 'editor', 'viewer') then
    raise exception 'invalid_role' using errcode = '22023';
  end if;
  update public.household_members
  set role = p_role
  where household_id = p_household_id and user_id = p_user_id;
  if not found then
    raise exception 'not_a_member' using errcode = '22023';
  end if;
  perform private.log_event(p_household_id, v_uid, 'member_role_changed', p_user_id::text);
end;
$$;

-- ---------------------------------------------------------------------------
-- delete_household: owner only, even with other members (R1.2). Cascades to
-- memberships, portfolios (and their assignments, snapshots and alert
-- settings), people, invites and events. Linked accounts and their holdings
-- stay with their linkers. No household_events row: the log goes with the
-- household; telling the other members is the API's job (R2.5).
-- ---------------------------------------------------------------------------
create function public.delete_household(p_household_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.require_uid();
  perform private.require_role(p_household_id, 'owner');
  delete from public.households where id = p_household_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on function
  public.deletion_blockers(),
  public.set_member_role(uuid, uuid, text),
  public.delete_household(uuid)
from public, anon, authenticated, service_role;

grant execute on function
  public.deletion_blockers(),
  public.set_member_role(uuid, uuid, text),
  public.delete_household(uuid)
to authenticated;
