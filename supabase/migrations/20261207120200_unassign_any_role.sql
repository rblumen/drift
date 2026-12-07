-- The linker can always take their own account out of a household they belong
-- to (spec-households R4.3: "Only the linker can add it to or remove it from a
-- household").
--
-- unassign_account required editor or above, so a linker later made a viewer
-- could no longer withdraw an account they had assigned: their brokerage data
-- stayed shared until they left the household. Adding an account still needs
-- editor (assign_account is unchanged); removing it now needs only the linker
-- and any current membership. A former member has none, and their accounts
-- were already unassigned when they left (R8.1).
--
-- Same signature; create or replace keeps the grants.

create or replace function public.unassign_account(p_linked_account_id text, p_household_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
begin
  perform private.require_linker(p_linked_account_id, v_uid);
  if private.household_role(p_household_id) is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  delete from public.account_assignments
  where linked_account_id = p_linked_account_id and household_id = p_household_id;
  if not found then
    raise exception 'not_assigned' using errcode = '22023';
  end if;
  perform private.log_event(p_household_id, v_uid, 'account_unassigned', p_linked_account_id);
end;
$$;
