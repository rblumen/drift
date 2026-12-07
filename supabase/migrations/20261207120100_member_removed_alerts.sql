-- A member who leaves or is removed loses their drift alerts for the
-- household's portfolios (spec-households R8.1; spec-account-linking §5.13).
--
-- alert_checks rows reference the portfolio and the user, not the membership,
-- so they outlived a departure. RLS already hid them from the former member,
-- but the alert cron runs with the secret key and would have kept evaluating
-- them and emailing someone who can no longer see the portfolio. They are now
-- deleted with the membership, in the same transaction as the unassignment.
--
-- Same signature; create or replace keeps the trigger and grants. Otherwise
-- unchanged from 20261207120000_member_triggers_lock_household.sql.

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

  delete from public.alert_checks ac
  where ac.user_id = old.user_id
    and ac.portfolio_id in (
      select p.id from public.portfolios p where p.household_id = old.household_id
    );

  if not exists (select 1 from public.household_members m where m.household_id = old.household_id) then
    delete from public.households h where h.id = old.household_id;
  end if;
  return old;
end;
$$;
