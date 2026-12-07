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
  ('vera', 'a0000000-0000-4000-8000-000000000063'),
  ('otto', 'a0000000-0000-4000-8000-000000000064'),
  ('pia',  'a0000000-0000-4000-8000-000000000065'),
  ('quin', 'a0000000-0000-4000-8000-000000000066'),
  ('rae',  'a0000000-0000-4000-8000-000000000067'),
  ('solo', 'a0000000-0000-4000-8000-000000000068'),
  ('ina',  'a0000000-0000-4000-8000-000000000069'),
  ('uma',  'a0000000-0000-4000-8000-00000000006a');

create function tests.act_as(p_actor text) returns void language plpgsql as $$
declare
  v_id uuid;
begin
  select a.id into strict v_id from tests.actors a where a.name = p_actor;
  perform set_config('request.jwt.claims', json_build_object('sub', v_id, 'role', 'authenticated', 'session_id', v_id)::text, true);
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
--   T1 "Otto & Pia": otto owner, pia editor  (ownership handed over, R8.4a)
--   T2 "Quin & Rae": quin owner, rae editor  (household deleted, R8.4b)
-- Every auth user also gets a personal household from the signup trigger
-- (solo has nothing else).
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, email_confirmed_at)
select a.id, a.name || '@example.test', now() from tests.actors a;
-- Each actor's session_id is their user ID (20261207121000_require_live_session.sql).
insert into auth.sessions (id, user_id)
select a.id, a.id from tests.actors a;
-- uma never confirmed her email.
update auth.users set email_confirmed_at = null where id = 'a0000000-0000-4000-8000-00000000006a';

insert into public.households (id, name, created_by) values
  ('b0000000-0000-4000-8000-000000000061', 'Shared', 'a0000000-0000-4000-8000-000000000061'),
  ('b0000000-0000-4000-8000-000000000062', 'Eddy other', 'a0000000-0000-4000-8000-000000000062'),
  ('b0000000-0000-4000-8000-000000000064', 'Otto & Pia', 'a0000000-0000-4000-8000-000000000064'),
  ('b0000000-0000-4000-8000-000000000065', 'Quin & Rae', 'a0000000-0000-4000-8000-000000000066'),
  ('b0000000-0000-4000-8000-000000000063', 'Team two', 'a0000000-0000-4000-8000-000000000061');

insert into public.household_members (household_id, user_id, role, display_name) values
  ('b0000000-0000-4000-8000-000000000061', 'a0000000-0000-4000-8000-000000000061', 'owner', 'Olga'),
  ('b0000000-0000-4000-8000-000000000061', 'a0000000-0000-4000-8000-000000000062', 'editor', 'Eddy'),
  ('b0000000-0000-4000-8000-000000000061', 'a0000000-0000-4000-8000-000000000063', 'viewer', 'Vera'),
  ('b0000000-0000-4000-8000-000000000062', 'a0000000-0000-4000-8000-000000000062', 'owner', 'Eddy'),
  ('b0000000-0000-4000-8000-000000000064', 'a0000000-0000-4000-8000-000000000064', 'owner', 'Otto'),
  ('b0000000-0000-4000-8000-000000000064', 'a0000000-0000-4000-8000-000000000065', 'editor', 'Pia'),
  ('b0000000-0000-4000-8000-000000000065', 'a0000000-0000-4000-8000-000000000066', 'owner', 'Quin'),
  ('b0000000-0000-4000-8000-000000000065', 'a0000000-0000-4000-8000-000000000067', 'editor', 'Rae'),
  ('b0000000-0000-4000-8000-000000000063', 'a0000000-0000-4000-8000-000000000061', 'owner', 'Olga');

-- Invites (token hashes are synthetic). S is "Shared", T is "Team two".
insert into public.household_invites (household_id, email, role, token_hash, expires_at, invited_by, revoked_at) values
  ('b0000000-0000-4000-8000-000000000061', 'Ina@Example.TEST',   'editor', repeat('1', 64), now() + interval '7 days', 'a0000000-0000-4000-8000-000000000061', null),
  ('b0000000-0000-4000-8000-000000000063', 'ina@example.test',   'editor', repeat('2', 64), now() - interval '1 minute', 'a0000000-0000-4000-8000-000000000061', null),
  ('b0000000-0000-4000-8000-000000000061', 'ina@example.test',   'owner',  repeat('3', 64), now() + interval '7 days', 'a0000000-0000-4000-8000-000000000061', now()),
  ('b0000000-0000-4000-8000-000000000063', 'other@example.test', 'editor', repeat('4', 64), now() + interval '7 days', 'a0000000-0000-4000-8000-000000000061', null),
  ('b0000000-0000-4000-8000-000000000061', 'uma@example.test',   'editor', repeat('5', 64), now() + interval '7 days', 'a0000000-0000-4000-8000-000000000061', null),
  ('b0000000-0000-4000-8000-000000000061', 'eddy@example.test',  'owner',  repeat('6', 64), now() + interval '7 days', 'a0000000-0000-4000-8000-000000000061', null);

insert into public.portfolios (id, household_id, name, state, schema_version) values
  ('c0000000-0000-4000-8000-000000000061', 'b0000000-0000-4000-8000-000000000061', 'Ours', '{"version": 1}', 1),
  ('c0000000-0000-4000-8000-000000000062', 'b0000000-0000-4000-8000-000000000062', 'Eddy', '{"version": 1}', 1),
  ('c0000000-0000-4000-8000-000000000064', 'b0000000-0000-4000-8000-000000000064', 'Ours', '{"version": 1}', 1),
  ('c0000000-0000-4000-8000-000000000065', 'b0000000-0000-4000-8000-000000000065', 'Ours', '{"version": 1}', 1);

insert into public.brokerage_logins (id, user_id, institution, status) values
  ('login-pia-1', 'a0000000-0000-4000-8000-000000000065', 'Brokerage A', 'ok'),
  ('login-rae-1', 'a0000000-0000-4000-8000-000000000067', 'Brokerage A', 'ok');
insert into public.linked_accounts (id, login_id, user_id, institution, name, mask) values
  ('acct-pia-1', 'login-pia-1', 'a0000000-0000-4000-8000-000000000065', 'Brokerage A', 'IRA', '6501'),
  ('acct-rae-1', 'login-rae-1', 'a0000000-0000-4000-8000-000000000067', 'Brokerage A', 'IRA', '6701');
insert into public.account_assignments (linked_account_id, household_id, portfolio_id) values
  ('acct-pia-1', 'b0000000-0000-4000-8000-000000000064', 'c0000000-0000-4000-8000-000000000064'),
  ('acct-rae-1', 'b0000000-0000-4000-8000-000000000065', 'c0000000-0000-4000-8000-000000000065');
insert into public.alert_checks (user_id, portfolio_id, schedule) values
  ('a0000000-0000-4000-8000-000000000065', 'c0000000-0000-4000-8000-000000000064', 'daily'),
  ('a0000000-0000-4000-8000-000000000067', 'c0000000-0000-4000-8000-000000000065', 'daily');

-- Vera linked an account and assigned it to S while she was an editor; she
-- has since been made a viewer.
insert into public.brokerage_logins (id, user_id, institution, status) values
  ('login-vera-1', 'a0000000-0000-4000-8000-000000000063', 'Brokerage A', 'ok'),
  ('login-olga-1', 'a0000000-0000-4000-8000-000000000061', 'Brokerage B', 'ok');
insert into public.linked_accounts (id, login_id, user_id, institution, name, mask) values
  ('acct-vera-1', 'login-vera-1', 'a0000000-0000-4000-8000-000000000063', 'Brokerage A', 'IRA', '6301'),
  ('acct-olga-1', 'login-olga-1', 'a0000000-0000-4000-8000-000000000061', 'Brokerage B', 'Taxable', '6101');
insert into public.account_assignments (linked_account_id, household_id, portfolio_id) values
  ('acct-vera-1', 'b0000000-0000-4000-8000-000000000061', 'c0000000-0000-4000-8000-000000000061'),
  ('acct-olga-1', 'b0000000-0000-4000-8000-000000000061', 'c0000000-0000-4000-8000-000000000061');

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
-- Size limits on what users write (state 1 MiB, mappings 256 KiB, one mapping
-- 1 KiB, class_overrides 64 KiB)
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select tests.eval_as('eddy', $q$select public.create_portfolio('b0000000-0000-4000-8000-000000000061', 'Big',
       jsonb_build_object('version', 1, 'pad', repeat('x', 1048576)))$q$) $$,
  '22023', 'payload_too_large',
  'create_portfolio rejects a state over 1 MiB'
);
select throws_ok(
  $$ select tests.eval_as('eddy', $q$select public.save_portfolio('c0000000-0000-4000-8000-000000000061', 0,
       jsonb_build_object('version', 1, 'pad', repeat('x', 1048576)), '{}')$q$) $$,
  '22023', 'payload_too_large',
  'save_portfolio rejects a state over 1 MiB'
);
select throws_ok(
  $$ select tests.eval_as('vera', $q$select public.save_portfolio('c0000000-0000-4000-8000-000000000061', 0,
       jsonb_build_object('version', 1, 'pad', repeat('x', 1048576)), '{}')$q$) $$,
  '42501', 'forbidden',
  'the role check comes first: a viewer gets forbidden, not payload_too_large'
);
select throws_ok(
  $$ select tests.eval_as('eddy', $q$select public.save_portfolio('c0000000-0000-4000-8000-000000000061', 0,
       '{"version": 1}', jsonb_build_object('acct-olga-1', repeat('x', 262144)))$q$) $$,
  '22023', 'payload_too_large',
  'save_portfolio rejects mappings over 256 KiB'
);
select throws_ok(
  $$ select tests.eval_as('eddy', $q$select public.save_portfolio('c0000000-0000-4000-8000-000000000061', 0,
       '{"version": 1}', jsonb_build_object('acct-olga-1', repeat('x', 1025)))$q$) $$,
  '22023', 'payload_too_large',
  'save_portfolio rejects a single mapping over 1 KiB'
);
select throws_ok(
  $$ select tests.exec_as('eddy', $q$select public.map_account('acct-olga-1', 'c0000000-0000-4000-8000-000000000061', repeat('x', 1025))$q$) $$,
  '22023', 'payload_too_large',
  'map_account rejects an account ID over 1 KiB'
);
select is(
  (select revision from public.portfolios where id = 'c0000000-0000-4000-8000-000000000061'),
  0::bigint,
  'rejected saves wrote nothing'
);
select is(
  tests.eval_as('eddy', $$select public.save_portfolio('c0000000-0000-4000-8000-000000000061', 0,
    jsonb_build_object('version', 1, 'pad', repeat('x', 500000)), '{"acct-olga-1": "account-1"}')$$)::jsonb,
  '{"status": "ok", "revision": 1}'::jsonb,
  'a large state under the limit, with a mapping, saves'
);
select throws_ok(
  $$ insert into public.portfolios (household_id, name, state, schema_version)
     values ('b0000000-0000-4000-8000-000000000061', 'Direct', jsonb_build_object('version', 1, 'pad', repeat('x', 1048576)), 1) $$,
  '23514', null,
  'the check constraint also stops an oversized state written outside the RPCs'
);
select throws_ok(
  $$ select tests.exec_as('olga', $q$insert into public.alert_checks (portfolio_id, schedule, class_overrides)
       values ('c0000000-0000-4000-8000-000000000061', 'weekly', jsonb_build_object('pad', repeat('x', 65536)))$q$) $$,
  '23514', null,
  'alert class_overrides over 64 KiB are rejected'
);
select lives_ok(
  $$ select tests.exec_as('olga', $q$update public.alert_checks set class_overrides = '{"us_equity": {"window_days": 10}}'
       where portfolio_id = 'c0000000-0000-4000-8000-000000000061'$q$) $$,
  'ordinary class_overrides save'
);

-- ---------------------------------------------------------------------------
-- Deleting a Drift user who is a household's only owner (R1.3, R8.3, R8.4)
-- ---------------------------------------------------------------------------
select is(
  tests.eval_as('olga', $$select coalesce(jsonb_agg(jsonb_build_object('id', household_id, 'name', name)), '[]') from public.deletion_blockers()$$)::jsonb,
  '[{"id": "b0000000-0000-4000-8000-000000000061", "name": "Shared"}]'::jsonb,
  'deletion_blockers lists the shared household the caller alone owns, not their sole-member personal household'
);
select is(
  tests.eval_as('olga', $$select other_members from public.deletion_blockers()$$)::jsonb,
  '[{"user_id": "a0000000-0000-4000-8000-000000000062", "role": "editor", "display_name": "Eddy"},
    {"user_id": "a0000000-0000-4000-8000-000000000063", "role": "viewer", "display_name": "Vera"}]'::jsonb,
  'deletion_blockers names the other members as transfer targets'
);
select is(
  tests.eval_as('eddy', $$select count(*) from public.deletion_blockers()$$),
  '0',
  'deletion_blockers is empty for a member who owns no shared household alone'
);

-- No choice made: deleting the user fails and changes nothing.
select throws_ok(
  $$ delete from auth.users where id = 'a0000000-0000-4000-8000-000000000064' $$,
  '23514', 'last_owner',
  'deleting the only owner of a household with other members fails until they choose'
);

-- Role changes: owner only, and never the last owner away.
select is(
  tests.can('pia', $$select public.set_member_role('b0000000-0000-4000-8000-000000000064', 'a0000000-0000-4000-8000-000000000065', 'owner')$$),
  '42501',
  'set_member_role: an editor cannot change roles'
);
select throws_ok(
  $$ select tests.exec_as('otto', $q$select public.set_member_role('b0000000-0000-4000-8000-000000000064', 'a0000000-0000-4000-8000-000000000064', 'editor')$q$) $$,
  '23514', 'last_owner',
  'set_member_role: the only owner cannot step down'
);
select throws_ok(
  $$ select tests.exec_as('otto', $q$select public.set_member_role('b0000000-0000-4000-8000-000000000064', 'a0000000-0000-4000-8000-000000000061', 'owner')$q$) $$,
  '22023', 'not_a_member',
  'set_member_role: only a member can be given a role'
);
select throws_ok(
  $$ select tests.exec_as('otto', $q$select public.set_member_role('b0000000-0000-4000-8000-000000000064', 'a0000000-0000-4000-8000-000000000065', 'admin')$q$) $$,
  '22023', 'invalid_role',
  'set_member_role: the role must be owner, editor or viewer'
);

-- Choice (a): hand over ownership, then delete.
select lives_ok(
  $$ select tests.exec_as('otto', $q$select public.set_member_role('b0000000-0000-4000-8000-000000000064', 'a0000000-0000-4000-8000-000000000065', 'owner')$q$) $$,
  'R8.4a: the owner makes another member an owner'
);
select is(
  tests.eval_as('otto', $$select count(*) from public.deletion_blockers()$$),
  '0',
  'the household no longer blocks deletion'
);
create temp table otto_personal as
  select m.household_id from public.household_members m
  where m.user_id = 'a0000000-0000-4000-8000-000000000064' and m.household_id <> 'b0000000-0000-4000-8000-000000000064';
select lives_ok(
  $$ delete from auth.users where id = 'a0000000-0000-4000-8000-000000000064' $$,
  'R8.4a: the user can then be deleted'
);
select results_eq(
  $$ select user_id, role from public.household_members where household_id = 'b0000000-0000-4000-8000-000000000064' $$,
  $$ values ('a0000000-0000-4000-8000-000000000065'::uuid, 'owner'::text) $$,
  'the household survives with the new owner'
);
select is(
  (select count(*)::integer from public.account_assignments where linked_account_id = 'acct-pia-1')
  + (select count(*)::integer from public.alert_checks where user_id = 'a0000000-0000-4000-8000-000000000065'),
  2,
  'the remaining member keeps their account in the household and their alert'
);
select is(
  (select count(*)::integer from public.households where id in (select household_id from otto_personal)),
  0,
  'the deleted user''s sole-member personal household is deleted'
);

-- Choice (b): delete the household for everyone, then delete.
select is(
  tests.can('rae', $$select public.delete_household('b0000000-0000-4000-8000-000000000065')$$),
  '42501',
  'delete_household: an editor cannot delete the household'
);
select lives_ok(
  $$ select tests.exec_as('quin', $q$select public.delete_household('b0000000-0000-4000-8000-000000000065')$q$) $$,
  'R8.4b: the owner deletes a household that still has other members'
);
select is(
  tests.eval_as('rae', $$select count(*) from public.households where id = 'b0000000-0000-4000-8000-000000000065'$$),
  '0',
  'the other member loses access'
);
select is(
  (select count(*)::integer from public.account_assignments where linked_account_id = 'acct-rae-1')
  + (select count(*)::integer from public.alert_checks where user_id = 'a0000000-0000-4000-8000-000000000067')
  + (select count(*)::integer from public.portfolios where id = 'c0000000-0000-4000-8000-000000000065'),
  0,
  'its portfolio, the other member''s assignment and their alert are gone'
);
select is(
  (select count(*)::integer from public.linked_accounts where id = 'acct-rae-1'),
  1,
  'the other member keeps their own linked account'
);
select lives_ok(
  $$ delete from auth.users where id = 'a0000000-0000-4000-8000-000000000066' $$,
  'R8.4b: the owner can then be deleted'
);

-- A sole member is deleted with their household, as before.
create temp table solo_households as
  select m.household_id from public.household_members m where m.user_id = 'a0000000-0000-4000-8000-000000000068';
select lives_ok(
  $$ delete from auth.users where id = 'a0000000-0000-4000-8000-000000000068' $$,
  'a user who is the only member of their households is deleted'
);
select is(
  (select count(*)::integer from public.households where id in (select household_id from solo_households)),
  0,
  'and their households are deleted with them'
);

-- ---------------------------------------------------------------------------
-- Accepting an invite (R2.4): single use, unexpired, unrevoked, the invitee's
-- confirmed email; every failure looks the same
-- ---------------------------------------------------------------------------
select throws_ok(
  format($$ select tests.eval_as(%L, %L) $$, x.actor, format('select public.accept_invite(%L)', x.token)),
  '22023', 'invite_invalid', x.label
)
from (values
  ('ina',  repeat('2', 64), 'accept_invite: an expired invite is invalid'),
  ('ina',  repeat('3', 64), 'accept_invite: a revoked invite is invalid'),
  ('ina',  repeat('4', 64), 'accept_invite: an invite to another email is invalid'),
  ('uma',  repeat('5', 64), 'accept_invite: an unconfirmed email cannot accept'),
  ('eddy', repeat('6', 64), 'accept_invite: an existing member cannot accept'),
  ('ina',  repeat('7', 64), 'accept_invite: an unknown token is invalid'),
  ('ina',  'not-a-hash',    'accept_invite: a malformed token is invalid')
) as x(actor, token, label);

select is(
  (select count(*)::integer from public.household_members where user_id = 'a0000000-0000-4000-8000-000000000069' and household_id in ('b0000000-0000-4000-8000-000000000061', 'b0000000-0000-4000-8000-000000000063'))
  + (select count(*)::integer from public.household_invites where token_hash = repeat('6', 64) and accepted_at is not null),
  0,
  'failed accepts add no membership and use up no invite'
);

select is(
  tests.eval_as('ina', $$select public.accept_invite(repeat('1', 64))$$),
  'b0000000-0000-4000-8000-000000000061',
  'accept_invite: the invitee joins (email matched case-insensitively) and gets the household ID'
);
select results_eq(
  $$ select role, invited_by from public.household_members
     where household_id = 'b0000000-0000-4000-8000-000000000061' and user_id = 'a0000000-0000-4000-8000-000000000069' $$,
  $$ values ('editor'::text, 'a0000000-0000-4000-8000-000000000061'::uuid) $$,
  'the membership has the invite''s role and inviter'
);
select isnt(
  (select accepted_at from public.household_invites where token_hash = repeat('1', 64)), null,
  'the invite is marked accepted'
);
select is(
  (select count(*)::integer from public.household_events
   where household_id = 'b0000000-0000-4000-8000-000000000061' and kind = 'member_joined'
     and actor_id = 'a0000000-0000-4000-8000-000000000069' and subject_id = 'a0000000-0000-4000-8000-000000000069'),
  1,
  'the join is logged'
);
select is(
  (select count(*)::integer from public.household_people
   where household_id = 'b0000000-0000-4000-8000-000000000061' and user_id = 'a0000000-0000-4000-8000-000000000069'),
  1,
  'the new member gets a person for owner labels'
);
select throws_ok(
  $$ select tests.eval_as('ina', $q$select public.accept_invite(repeat('1', 64))$q$) $$,
  '22023', 'invite_invalid',
  'accept_invite: an invite works once'
);
select throws_ok(
  $$ insert into public.household_invites (household_id, email, role, token_hash)
     values ('b0000000-0000-4000-8000-000000000061', 'UMA@example.test', 'editor', repeat('8', 64)) $$,
  '23505', null,
  'one pending invite per household and email (case-insensitive)'
);
select lives_ok(
  $$ insert into public.household_invites (household_id, email, role, token_hash)
     values ('b0000000-0000-4000-8000-000000000061', 'ina@example.test', 'editor', repeat('9', 64)) $$,
  'accepted and revoked invites do not block a new one'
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
