-- Household membership edge cases (spec-households R1.3, R2, R4.3, R8).
--
-- Actors: olga (owner of S), eddy (editor of S), vera (viewer of S who linked
-- an account while she could edit), plus users from outside S.
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Test helpers (exist only inside this transaction; same as 02_household_access)
-- ---------------------------------------------------------------------------
create schema tests;

create table tests.actors (name text primary key, id uuid);
insert into tests.actors (name, id) values
  ('olga', 'a0000000-0000-4000-8000-000000000061'),
  ('eddy', 'a0000000-0000-4000-8000-000000000062'),
  ('vera', 'a0000000-0000-4000-8000-000000000063');

create function tests.act_as(p_actor text) returns void language plpgsql as $$
declare
  v_id uuid;
begin
  select a.id into strict v_id from tests.actors a where a.name = p_actor;
  perform set_config('request.jwt.claims', json_build_object('sub', v_id, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', v_id::text, true);
  set local role authenticated;
end;
$$;

create function tests.clear_claims() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
end;
$$;

-- Run a statement as an actor; effects persist.
create function tests.exec_as(p_actor text, p_sql text) returns void language plpgsql as $$
begin
  perform tests.act_as(p_actor);
  execute p_sql;
  reset role;
  perform tests.clear_claims();
end;
$$;

-- Run a single-value query as an actor and return the value as text; effects persist.
create function tests.eval_as(p_actor text, p_sql text) returns text language plpgsql as $$
declare
  v text;
begin
  perform tests.act_as(p_actor);
  execute p_sql into v;
  reset role;
  perform tests.clear_claims();
  return v;
end;
$$;

-- 'ok' if the actor may run the statement, else its SQLSTATE. Always rolled back.
create function tests.can(p_actor text, p_sql text) returns text language plpgsql as $$
begin
  begin
    perform tests.exec_as(p_actor, p_sql);
    raise exception 'rollback' using errcode = 'TSTOK';
  exception
    when sqlstate 'TSTOK' then
      return 'ok';
    when others then
      return sqlstate;
  end;
end;
$$;

-- ---------------------------------------------------------------------------
-- Fixture (synthetic)
--   S  "Shared":     olga owner, eddy editor, vera viewer
--   E  "Eddy other": eddy owner
-- Every auth user also gets a personal household from the signup trigger.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, email_confirmed_at)
select a.id, a.name || '@example.test', now() from tests.actors a;

insert into public.households (id, name, created_by) values
  ('b0000000-0000-4000-8000-000000000061', 'Shared', 'a0000000-0000-4000-8000-000000000061'),
  ('b0000000-0000-4000-8000-000000000062', 'Eddy other', 'a0000000-0000-4000-8000-000000000062');

insert into public.household_members (household_id, user_id, role, display_name) values
  ('b0000000-0000-4000-8000-000000000061', 'a0000000-0000-4000-8000-000000000061', 'owner', 'Olga'),
  ('b0000000-0000-4000-8000-000000000061', 'a0000000-0000-4000-8000-000000000062', 'editor', 'Eddy'),
  ('b0000000-0000-4000-8000-000000000061', 'a0000000-0000-4000-8000-000000000063', 'viewer', 'Vera'),
  ('b0000000-0000-4000-8000-000000000062', 'a0000000-0000-4000-8000-000000000062', 'owner', 'Eddy');

insert into public.portfolios (id, household_id, name, state, schema_version) values
  ('c0000000-0000-4000-8000-000000000061', 'b0000000-0000-4000-8000-000000000061', 'Ours', '{"version": 1}', 1),
  ('c0000000-0000-4000-8000-000000000062', 'b0000000-0000-4000-8000-000000000062', 'Eddy', '{"version": 1}', 1);

-- Vera linked an account and assigned it to S while she was an editor; she
-- has since been made a viewer.
insert into public.brokerage_logins (id, user_id, institution, status) values
  ('login-vera-1', 'a0000000-0000-4000-8000-000000000063', 'Brokerage A', 'ok');
insert into public.linked_accounts (id, login_id, user_id, institution, name, mask) values
  ('acct-vera-1', 'login-vera-1', 'a0000000-0000-4000-8000-000000000063', 'Brokerage A', 'IRA', '6301');
insert into public.account_assignments (linked_account_id, household_id, portfolio_id) values
  ('acct-vera-1', 'b0000000-0000-4000-8000-000000000061', 'c0000000-0000-4000-8000-000000000061');

insert into public.alert_checks (user_id, portfolio_id, schedule) values
  ('a0000000-0000-4000-8000-000000000061', 'c0000000-0000-4000-8000-000000000061', 'daily'),
  ('a0000000-0000-4000-8000-000000000062', 'c0000000-0000-4000-8000-000000000061', 'daily'),
  ('a0000000-0000-4000-8000-000000000062', 'c0000000-0000-4000-8000-000000000062', 'weekly');

-- ---------------------------------------------------------------------------
-- Membership triggers lock the household (R1.3, R8.1)
-- Two concurrent transactions can't be run from one pgTAP transaction, so this
-- pins the lock in the function source; the behaviour tests below and in
-- 02_household_access.sql check the triggers still work.
-- ---------------------------------------------------------------------------
select matches(
  (select p.prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'private' and p.proname = f.fn),
  'from public\.households h where h\.id = old\.household_id for update',
  format('private.%s locks the household row first', f.fn)
)
from (values ('protect_last_owner'), ('after_member_removed')) as f(fn);

select throws_ok(
  $$ update public.household_members set role = 'editor'
     where household_id = 'b0000000-0000-4000-8000-000000000061' and user_id = 'a0000000-0000-4000-8000-000000000061' $$,
  '23514', 'last_owner',
  'R1.3: the last owner still cannot step down'
);

-- ---------------------------------------------------------------------------
-- The linker withdraws their account with any role (R4.3)
-- ---------------------------------------------------------------------------
select is(
  tests.can('eddy', $$select public.unassign_account('acct-vera-1', 'b0000000-0000-4000-8000-000000000061')$$),
  '42501',
  'unassign_account: an editor who is not the linker is denied'
);
select is(
  tests.can('vera', $$select public.assign_account('acct-vera-1', 'c0000000-0000-4000-8000-000000000061')$$),
  '42501',
  'assign_account: a viewer cannot add their account (adding still needs editor)'
);
select lives_ok(
  $$ select tests.exec_as('vera', $q$select public.unassign_account('acct-vera-1', 'b0000000-0000-4000-8000-000000000061')$q$) $$,
  'unassign_account: a viewer who linked the account withdraws it'
);
select is(
  (select count(*)::integer from public.account_assignments where linked_account_id = 'acct-vera-1'),
  0,
  'the account is no longer in the household'
);
select is(
  (select count(*)::integer from public.household_events
   where household_id = 'b0000000-0000-4000-8000-000000000061' and kind = 'account_unassigned' and subject_id = 'acct-vera-1'),
  1,
  'the withdrawal is logged'
);
select throws_ok(
  $$ select tests.exec_as('vera', $q$select public.unassign_account('acct-vera-1', 'b0000000-0000-4000-8000-000000000062')$q$) $$,
  '42501', 'forbidden',
  'unassign_account: the linker still needs a membership in the household'
);

-- ---------------------------------------------------------------------------
-- Leaving drops the member's alerts for the household (R8.1, §5.13)
-- Keep this section last: eddy leaves S here.
-- ---------------------------------------------------------------------------
delete from public.household_members
where household_id = 'b0000000-0000-4000-8000-000000000061'
  and user_id = 'a0000000-0000-4000-8000-000000000062';

select is(
  (select count(*)::integer from public.alert_checks
   where user_id = 'a0000000-0000-4000-8000-000000000062' and portfolio_id = 'c0000000-0000-4000-8000-000000000061'),
  0,
  'R8.1: a member who leaves has their alerts on the household''s portfolios deleted'
);
select is(
  (select count(*)::integer from public.alert_checks
   where user_id = 'a0000000-0000-4000-8000-000000000062' and portfolio_id = 'c0000000-0000-4000-8000-000000000062'),
  1,
  'the leaving member keeps their alerts in their other households'
);
select is(
  (select count(*)::integer from public.alert_checks
   where user_id = 'a0000000-0000-4000-8000-000000000061' and portfolio_id = 'c0000000-0000-4000-8000-000000000061'),
  1,
  'the remaining members keep their alerts'
);

select * from finish();
rollback;
