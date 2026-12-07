-- Membership triggers serialize per household (spec-households R1.3, R8.1).
--
-- private.protect_last_owner and private.after_member_removed read the
-- household's other members and decide from what they see. Without a lock, two
-- transactions changing members of one household at the same time each see the
-- other's row still there:
--   * two owners stepping down (or leaving) together both pass the "another
--     owner exists" check, and the household keeps members but no owner;
--   * the last two members leaving together each see the other, neither
--     deletes the household, and its portfolios are left with nobody to reach
--     or delete them.
--
-- Both functions now take a row lock on the household first, so membership
-- changes in one household run one after the other. Under READ COMMITTED each
-- later statement in the function takes a fresh snapshot, so the second
-- transaction, once it has the lock, sees the first one's committed change.
--
-- When the household itself is being deleted (the delete cascades to its
-- members), its row is already gone in this transaction: the lock finds
-- nothing, and the triggers let the cascade through as before.
--
-- Concurrent membership writers should take the household lock first too
-- (public.accept_invite does), so every path locks household before member or
-- invite rows and two of them can't deadlock on each other. Deleting one Drift
-- user locks each of their households in turn; Postgres detects and aborts the
-- rare deadlock between two deletions that share two households, and the
-- deletion is retried (spec-account-linking §5.8).
--
-- Same signatures; create or replace keeps the triggers and grants.

create or replace function private.protect_last_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- One membership change per household at a time.
  perform 1 from public.households h where h.id = old.household_id for update;
  if not found then
    -- The household is being deleted and is cascading to its members.
    if tg_op = 'DELETE' then
      return old;
    end if;
    return new;
  end if;

  if old.role <> 'owner' then
    if tg_op = 'DELETE' then
      return old;
    end if;
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if new.role = 'owner' then
      return new;
    end if;
    if not exists (
      select 1 from public.household_members m
      where m.household_id = old.household_id and m.role = 'owner' and m.user_id <> old.user_id
    ) then
      raise exception 'last_owner' using errcode = '23514';
    end if;
    return new;
  end if;

  -- DELETE
  if exists (
    select 1 from public.household_members m
    where m.household_id = old.household_id and m.user_id <> old.user_id
  ) and not exists (
    select 1 from public.household_members m
    where m.household_id = old.household_id and m.role = 'owner' and m.user_id <> old.user_id
  ) then
    raise exception 'last_owner' using errcode = '23514';
  end if;
  return old;
end;
$$;

create or replace function private.after_member_removed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Already held when protect_last_owner ran for this row; taken again so this
  -- function is safe on its own. Nothing to lock if the household is being
  -- deleted, and nothing below then matters: its rows go with it.
  perform 1 from public.households h where h.id = old.household_id for update;

  delete from public.account_assignments aa
  where aa.household_id = old.household_id
    and aa.linked_account_id in (
      select la.id from public.linked_accounts la where la.user_id = old.user_id
    );

  if not exists (select 1 from public.household_members m where m.household_id = old.household_id) then
    delete from public.households h where h.id = old.household_id;
  end if;
  return old;
end;
$$;
