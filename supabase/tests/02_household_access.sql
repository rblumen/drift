-- Household isolation at the database level (spec §9 "Database + API", the
-- database half; spec-households R1, R4, R5, R8, R10).
--
-- Actors, for every table and RPC: non-member (nora), viewer (vic), editor
-- (sam), owner (alex), former member (fern), plus anon.
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Test helpers (exist only inside this transaction)
-- ---------------------------------------------------------------------------
create schema tests;

create table tests.actors (name text primary key, id uuid);
insert into tests.actors (name, id) values
  ('alex', 'a0000000-0000-4000-8000-000000000001'),
  ('sam',  'a0000000-0000-4000-8000-000000000002'),
  ('vic',  'a0000000-0000-4000-8000-000000000003'),
  ('nora', 'a0000000-0000-4000-8000-000000000004'),
  ('fern', 'a0000000-0000-4000-8000-000000000005'),
  ('anon', null),
  ('service', null);

-- Switch to an actor's role and JWT claims for the rest of the (sub)transaction.
-- A signed-in actor's session_id is their user ID, which names the auth.sessions
-- row the fixture adds (20261207121000_require_live_session.sql).
create function tests.act_as(p_actor text) returns void language plpgsql as $$
declare
  v_id uuid;
  v_role text;
begin
  if p_actor = 'anon' then
    v_role := 'anon';
  elsif p_actor = 'service' then
    v_role := 'service_role';
  else
    select a.id into strict v_id from tests.actors a where a.name = p_actor;
    v_role := 'authenticated';
  end if;
  perform set_config('request.jwt.claims', json_build_object('sub', v_id, 'role', v_role, 'session_id', v_id)::text, true);
  perform set_config('request.jwt.claim.sub', coalesce(v_id::text, ''), true);
  execute format('set local role %I', v_role);
end;
$$;

-- Call right after `reset role` (the actor's role can't see schema tests).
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

-- Number of rows an actor sees.
create function tests.rows_as(p_actor text, p_sql text) returns integer language sql as $$
  select tests.eval_as(p_actor, 'select count(*) from (' || p_sql || ') q')::integer;
$$;

-- 'ok' if the actor may run the statement, else its SQLSTATE. Always rolled
-- back, so matrix rows don't affect each other.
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
--   H  "Alex & Sam":  alex owner, sam editor, vic viewer, fern editor (leaves below)
--   K  "Sam private": sam owner
--   A  "Alex private": alex owner
--   nora: member of nothing but her own personal household
-- ---------------------------------------------------------------------------
insert into auth.users (id, email)
select a.id, a.name || '@example.test' from tests.actors a where a.id is not null;
insert into auth.sessions (id, user_id)
select a.id, a.id from tests.actors a where a.id is not null;

insert into public.households (id, name, created_by) values
  ('b0000000-0000-4000-8000-000000000001', 'Alex & Sam', 'a0000000-0000-4000-8000-000000000001'),
  ('b0000000-0000-4000-8000-000000000002', 'Sam private', 'a0000000-0000-4000-8000-000000000002'),
  ('b0000000-0000-4000-8000-000000000003', 'Alex private', 'a0000000-0000-4000-8000-000000000001');

insert into public.household_members (household_id, user_id, role, display_name) values
  ('b0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'owner', 'Alex'),
  ('b0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002', 'editor', 'Sam'),
  ('b0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000003', 'viewer', 'Vic'),
  ('b0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000005', 'editor', 'Fern'),
  ('b0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000002', 'owner', 'Sam'),
  ('b0000000-0000-4000-8000-000000000003', 'a0000000-0000-4000-8000-000000000001', 'owner', 'Alex');

insert into public.household_people (id, household_id, name, user_id) values
  ('d0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'Alex', 'a0000000-0000-4000-8000-000000000001'),
  ('d0000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'Sam', 'a0000000-0000-4000-8000-000000000002'),
  ('d0000000-0000-4000-8000-000000000003', 'b0000000-0000-4000-8000-000000000002', 'Sam', 'a0000000-0000-4000-8000-000000000002'),
  ('d0000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000003', 'Alex', 'a0000000-0000-4000-8000-000000000001');

insert into public.household_events (household_id, actor_id, kind, subject_id) values
  ('b0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'member_joined', 'a0000000-0000-4000-8000-000000000002');

insert into public.portfolios (id, household_id, name, state, schema_version) values
  ('c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'Ours', '{"version": 1}', 1),
  ('c0000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'Second', '{"version": 1}', 1),
  ('c0000000-0000-4000-8000-000000000003', 'b0000000-0000-4000-8000-000000000002', 'Mine', '{"version": 1}', 1),
  ('c0000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000003', 'Mine', '{"version": 1}', 1);

insert into public.brokerage_logins (id, user_id, institution, status) values
  ('login-alex-1', 'a0000000-0000-4000-8000-000000000001', 'Brokerage A', 'ok'),
  ('login-sam-1',  'a0000000-0000-4000-8000-000000000002', 'Brokerage A', 'needs_reauth'),
  ('login-sam-2',  'a0000000-0000-4000-8000-000000000002', 'Brokerage B', 'ok'),
  ('login-vic-1',  'a0000000-0000-4000-8000-000000000003', 'Brokerage B', 'ok'),
  ('login-fern-1', 'a0000000-0000-4000-8000-000000000005', 'Brokerage B', 'ok');

insert into public.linked_accounts (id, login_id, user_id, institution, name, mask) values
  ('acct-alex-joint',   'login-alex-1', 'a0000000-0000-4000-8000-000000000001', 'Brokerage A', 'Joint taxable', '1234'),
  ('acct-alex-roth',    'login-alex-1', 'a0000000-0000-4000-8000-000000000001', 'Brokerage A', 'Roth IRA', '5678'),
  ('acct-alex-private', 'login-alex-1', 'a0000000-0000-4000-8000-000000000001', 'Brokerage A', 'Brokerage', '9012'),
  ('acct-sam-joint',    'login-sam-1',  'a0000000-0000-4000-8000-000000000002', 'Brokerage A', 'Joint taxable', '1234'),
  ('acct-sam-401k',     'login-sam-1',  'a0000000-0000-4000-8000-000000000002', 'Brokerage A', '401(k)', '3456'),
  ('acct-sam-new',      'login-sam-1',  'a0000000-0000-4000-8000-000000000002', 'Brokerage A', 'IRA', '7890'),
  ('acct-sam-old',      'login-sam-2',  'a0000000-0000-4000-8000-000000000002', 'Brokerage B', '401(k)', '3456'),
  ('acct-vic-1',        'login-vic-1',  'a0000000-0000-4000-8000-000000000003', 'Brokerage B', 'IRA', '1111'),
  ('acct-fern-ira',     'login-fern-1', 'a0000000-0000-4000-8000-000000000005', 'Brokerage B', 'IRA', '2222');

insert into public.account_assignments (linked_account_id, household_id, portfolio_id) values
  ('acct-alex-joint', 'b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001'),
  ('acct-alex-roth',  'b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001'),
  ('acct-alex-roth',  'b0000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000004'),
  ('acct-sam-joint',  'b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001'),
  ('acct-sam-401k',   'b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000002'),
  ('acct-sam-401k',   'b0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000003'),
  ('acct-sam-old',    'b0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000003'),
  ('acct-fern-ira',   'b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001');

insert into public.account_duplicates (household_id, linked_account_id, other_linked_account_id, status) values
  ('b0000000-0000-4000-8000-000000000001', 'acct-alex-joint', 'acct-sam-joint', 'suggested'),
  ('b0000000-0000-4000-8000-000000000002', 'acct-sam-401k', 'acct-sam-old', 'suggested');

insert into public.holdings (linked_account_id, security_id, ticker, kind, units, market_value, as_of)
select la.id, 'SEC-1', 'TEST1', 'etf', 10, 1000, now() from public.linked_accounts la;
insert into public.holdings (linked_account_id, security_id, ticker, kind, units, market_value, as_of) values
  ('acct-alex-joint', 'CASH:USD', null, null, null, 50, now());

-- Started an hour ago, so begin_sync's cooldown (20261207121100) doesn't apply.
insert into public.sync_runs (user_id, trigger, started_at, lease_expires_at, status) values
  ('a0000000-0000-4000-8000-000000000001', 'manual', now() - interval '1 hour', now() - interval '58 minutes', 'ok');

insert into public.portfolio_snapshots (portfolio_id, snapshot_date, taken_at, source, classes, in_band, engine_sha) values
  ('c0000000-0000-4000-8000-000000000001', '2026-11-27', now(), 'cron', '{}', true, 'test-sha'),
  ('c0000000-0000-4000-8000-000000000003', '2026-11-27', now(), 'cron', '{}', true, 'test-sha');

insert into public.alert_checks (user_id, portfolio_id, schedule) values
  ('a0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 'daily'),
  ('a0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000003', 'weekly');

-- Server-only rows, so "nobody reads them" is tested against real rows.
insert into public.snaptrade_users (user_id, snaptrade_user_id, user_secret_enc) values
  ('a0000000-0000-4000-8000-000000000001', 'st-test-1', 'v1:AAAA');
insert into public.waitlist (email, interest) values ('someone@example.test', 'beta');
insert into public.household_invites (household_id, email, role, token_hash) values
  ('b0000000-0000-4000-8000-000000000001', 'invitee@example.test', 'editor', repeat('a', 64));
insert into public.support_reports (user_id, description) values
  ('a0000000-0000-4000-8000-000000000001', 'synthetic report');
insert into public.support_access_log (accessed_by, subject_user_id, scope, reason) values
  ('maintainer', 'a0000000-0000-4000-8000-000000000001', 'sync_runs', 'test');
insert into public.referral_codes (code, user_id) values ('ALEXCODE', 'a0000000-0000-4000-8000-000000000001');
insert into public.rate_limits (key, window_start, count) values ('test:route', now(), 1);

-- Fern leaves H: now a former member.
delete from public.household_members
where household_id = 'b0000000-0000-4000-8000-000000000001'
  and user_id = 'a0000000-0000-4000-8000-000000000005';

select is(
  (select count(*)::integer from public.account_assignments where linked_account_id = 'acct-fern-ira'),
  0,
  'R8.1: a member who leaves has their linked accounts unassigned from the household'
);
select is(
  (select count(*)::integer from public.linked_accounts where id = 'acct-fern-ira'),
  1,
  'R8.1: the leaving member keeps their own linked account'
);

-- ---------------------------------------------------------------------------
-- Role matrix: reads of H's rows (spec §9, spec-households R1.2 "View")
-- ---------------------------------------------------------------------------
select is(
  tests.rows_as(a.name, r.sql),
  case when a.member then r.expected else 0 end,
  format('%s sees %s of H''s %s', a.name, case when a.member then r.expected else 0 end, r.label)
)
from (values
  ('households',          $$select 1 from public.households where id = 'b0000000-0000-4000-8000-000000000001'$$, 1),
  ('household_members',   $$select 1 from public.household_members where household_id = 'b0000000-0000-4000-8000-000000000001'$$, 3),
  ('household_people',    $$select 1 from public.household_people where household_id = 'b0000000-0000-4000-8000-000000000001'$$, 2),
  ('household_events',    $$select 1 from public.household_events where household_id = 'b0000000-0000-4000-8000-000000000001'$$, 1),
  ('portfolios',          $$select 1 from public.portfolios where household_id = 'b0000000-0000-4000-8000-000000000001'$$, 2),
  ('account_assignments', $$select 1 from public.account_assignments where household_id = 'b0000000-0000-4000-8000-000000000001'$$, 4),
  ('account_duplicates',  $$select 1 from public.account_duplicates where household_id = 'b0000000-0000-4000-8000-000000000001'$$, 1),
  ('linked_accounts',     $$select 1 from public.linked_accounts where id in ('acct-alex-joint', 'acct-alex-roth', 'acct-sam-joint', 'acct-sam-401k')$$, 4),
  ('brokerage_logins',    $$select 1 from public.brokerage_logins where id in ('login-alex-1', 'login-sam-1')$$, 2),
  ('holdings',            $$select 1 from public.holdings where linked_account_id in ('acct-alex-joint', 'acct-alex-roth', 'acct-sam-joint', 'acct-sam-401k')$$, 5),
  ('portfolio_snapshots', $$select 1 from public.portfolio_snapshots where portfolio_id = 'c0000000-0000-4000-8000-000000000001'$$, 1)
) as r(label, sql, expected)
cross join (values ('nora', false), ('fern', false), ('vic', true), ('sam', true), ('alex', true)) as a(name, member)
order by r.label, a.name;

-- Linker-only rows: unassigned accounts, other logins, other households.
select is(tests.rows_as(x.actor, x.sql), x.expected, x.label)
from (values
  ('alex', $$select 1 from public.linked_accounts where id = 'acct-alex-private'$$, 1, 'R4.2: the linker sees their unassigned account'),
  ('sam',  $$select 1 from public.linked_accounts where id = 'acct-alex-private'$$, 0, 'R4.2: an editor does not see another member''s unassigned account'),
  ('vic',  $$select 1 from public.linked_accounts where id = 'acct-alex-private'$$, 0, 'R4.2: a viewer does not see another member''s unassigned account'),
  ('alex', $$select 1 from public.holdings where linked_account_id = 'acct-alex-private'$$, 1, 'the linker sees holdings of their unassigned account'),
  ('sam',  $$select 1 from public.holdings where linked_account_id = 'acct-alex-private'$$, 0, 'others do not see holdings of an unassigned account'),
  ('vic',  $$select 1 from public.linked_accounts where id = 'acct-vic-1'$$, 1, 'a viewer sees their own linked account'),
  ('alex', $$select 1 from public.linked_accounts where id = 'acct-vic-1'$$, 0, 'the owner does not see a viewer''s unassigned account'),
  ('sam',  $$select 1 from public.brokerage_logins where id = 'login-sam-2'$$, 1, 'the linker sees all their logins'),
  ('alex', $$select 1 from public.brokerage_logins where id = 'login-sam-2'$$, 0, 'a login with nothing assigned in your household is invisible'),
  ('alex', $$select 1 from public.brokerage_logins where id = 'login-sam-1' and status = 'needs_reauth'$$, 1, 'R4.5: members see another member''s login status (needs reconnection by Sam)'),
  ('fern', $$select 1 from public.linked_accounts where id = 'acct-fern-ira'$$, 1, 'a former member still sees their own linked account'),
  ('alex', $$select 1 from public.linked_accounts where id = 'acct-fern-ira'$$, 0, 'a former member''s account leaves the household'),
  ('alex', $$select 1 from public.households where id = 'b0000000-0000-4000-8000-000000000002'$$, 0, 'alex cannot see Sam''s private household'),
  ('sam',  $$select 1 from public.households where id = 'b0000000-0000-4000-8000-000000000002'$$, 1, 'sam sees their private household'),
  ('alex', $$select 1 from public.portfolios where id = 'c0000000-0000-4000-8000-000000000003'$$, 0, 'alex cannot see a portfolio in Sam''s private household'),
  ('alex', $$select 1 from public.portfolio_snapshots where portfolio_id = 'c0000000-0000-4000-8000-000000000003'$$, 0, 'alex cannot see snapshots of Sam''s private portfolio')
) as x(actor, sql, expected, label);

-- Cross-household non-detection (spec §9; spec-households R4.1).
select is(tests.rows_as(x.actor, x.sql), x.expected, x.label)
from (values
  ('sam',  $$select 1 from public.account_assignments where linked_account_id = 'acct-sam-401k'$$, 2, 'the linker sees both households'' assignments of their account'),
  ('alex', $$select 1 from public.account_assignments where linked_account_id = 'acct-sam-401k'$$, 1, 'a member of one household sees only that household''s assignment'),
  ('vic',  $$select 1 from public.account_assignments where linked_account_id = 'acct-sam-401k'$$, 1, 'a viewer sees only their household''s assignment'),
  ('nora', $$select 1 from public.account_assignments where linked_account_id = 'acct-sam-401k'$$, 0, 'a non-member sees no assignment'),
  ('alex', $$select 1 from public.account_assignments where linked_account_id = 'acct-alex-roth'$$, 2, 'alex sees the roth in both of alex''s households'),
  ('sam',  $$select 1 from public.account_assignments where linked_account_id = 'acct-alex-roth'$$, 1, 'sam cannot tell the roth is also in Alex''s private household'),
  ('sam',  $$select 1 from public.account_duplicates where 'acct-sam-401k' in (linked_account_id, other_linked_account_id)$$, 1, 'sam sees the duplicate suggestion in Sam''s private household'),
  ('alex', $$select 1 from public.account_duplicates where 'acct-sam-401k' in (linked_account_id, other_linked_account_id)$$, 0, 'no duplicate suggestion leaks across households'),
  ('alex', $$select 1 from public.linked_accounts where id = 'acct-sam-old'$$, 0, 'an account assigned only in another household is invisible'),
  ('alex', $$select 1 from public.holdings where linked_account_id = 'acct-sam-old'$$, 0, 'holdings of an account assigned only in another household are invisible')
) as x(actor, sql, expected, label);

-- Own-row tables.
select is(tests.rows_as(x.actor, x.sql), x.expected, x.label)
from (values
  ('alex', 'select 1 from public.profiles', 1, 'alex sees only their own profile'),
  ('vic',  'select 1 from public.profiles', 1, 'vic sees only their own profile'),
  ('alex', 'select 1 from public.sync_runs', 1, 'alex sees their own sync runs'),
  ('sam',  'select 1 from public.sync_runs', 0, 'sam does not see Alex''s sync runs'),
  ('alex', 'select 1 from public.alert_checks', 1, 'alex sees only their own alert settings'),
  ('sam',  'select 1 from public.alert_checks', 1, 'sam sees only their own alert settings'),
  ('alex', 'select 1 from public.referral_codes', 1, 'alex sees their own referral code'),
  ('sam',  'select 1 from public.referral_codes', 0, 'sam does not see Alex''s referral code')
) as x(actor, sql, expected, label);

-- ---------------------------------------------------------------------------
-- Nobody reads server-only tables (spec §9)
-- ---------------------------------------------------------------------------
select is(
  tests.can(a.name, format('select 1 from public.%I', t.tbl)),
  '42501',
  format('%s cannot read %s', a.name, t.tbl)
)
from (values ('snaptrade_users'), ('waitlist'), ('household_invites'), ('rate_limits'),
             ('support_reports'), ('support_access_log'), ('removed_logins')) as t(tbl)
cross join (values ('anon'), ('nora'), ('fern'), ('vic'), ('sam'), ('alex')) as a(name)
order by t.tbl, a.name;

-- anon reaches no table at all.
select is(tests.can('anon', format('select 1 from public.%I', c.relname)), '42501',
          format('anon cannot read %s', c.relname))
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
order by c.relname;

-- ---------------------------------------------------------------------------
-- No direct writes: users write only through RPCs (D7)
-- ---------------------------------------------------------------------------
select is(tests.can('alex', format('insert into public.%I default values', c.relname)), '42501',
          format('owner cannot insert directly into %s', c.relname))
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and c.relname <> 'alert_checks'
order by c.relname;

select is(tests.can('alex', format('delete from public.%I', c.relname)), '42501',
          format('owner cannot delete directly from %s', c.relname))
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and c.relname <> 'alert_checks'
order by c.relname;

select is(tests.can('alex', x.sql), '42501', x.label)
from (values
  ($$update public.households set name = 'x'$$, 'owner cannot update households directly'),
  ($$update public.household_members set role = 'owner'$$, 'owner cannot update memberships directly'),
  ($$update public.portfolios set name = 'x'$$, 'owner cannot update portfolios directly'),
  ($$update public.account_assignments set account_id = 'x'$$, 'owner cannot update assignments directly'),
  ($$update public.holdings set market_value = 0$$, 'linker cannot update holdings directly'),
  ($$update public.linked_accounts set name = 'x'$$, 'linker cannot update linked accounts directly'),
  ($$update public.brokerage_logins set status = 'ok'$$, 'linker cannot update logins directly'),
  ($$update public.sync_runs set status = 'ok'$$, 'user cannot update sync runs directly'),
  ($$update public.profiles set terms_accepted_at = now()$$, 'user cannot set terms_accepted_at'),
  ($$update public.alert_checks set episodes = '{}'$$, 'user cannot write alert episodes'),
  ($$update public.alert_checks set last_result = 'drift'$$, 'user cannot write alert results')
) as x(sql, label);

-- ---------------------------------------------------------------------------
-- Role matrix: RPCs (spec-households R1.2). Every call is rolled back.
-- ---------------------------------------------------------------------------
select is(
  tests.can(a.name, r.sql),
  case when a.rank >= r.min_rank then 'ok' else '42501' end,
  format('%s: %s %s', r.label, a.name, case when a.rank >= r.min_rank then 'allowed' else 'denied' end)
)
from (values
  ('create_portfolio',   $$select public.create_portfolio('b0000000-0000-4000-8000-000000000001', 'New', '{"version": 1}')$$, 2),
  ('rename_portfolio',   $$select public.rename_portfolio('c0000000-0000-4000-8000-000000000001', 'Renamed')$$, 2),
  ('delete_portfolio',   $$select public.delete_portfolio('c0000000-0000-4000-8000-000000000002')$$, 2),
  ('save_portfolio',     $$select public.save_portfolio('c0000000-0000-4000-8000-000000000001', 0, '{"version": 1}', '{}')$$, 2),
  ('map_account',        $$select public.map_account('acct-alex-joint', 'c0000000-0000-4000-8000-000000000001', 'account-1')$$, 2),
  ('set_account_owners', $$select public.set_account_owners('acct-alex-joint', 'b0000000-0000-4000-8000-000000000001', array['d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000002']::uuid[])$$, 2),
  ('move_account',       $$select public.move_account('acct-sam-joint', 'c0000000-0000-4000-8000-000000000002')$$, 2),
  ('add_person',         $$select public.add_person('b0000000-0000-4000-8000-000000000001', 'Kid')$$, 2),
  ('rename_person',      $$select public.rename_person('d0000000-0000-4000-8000-000000000002', 'Sam B')$$, 2),
  ('remove_person',      $$select public.remove_person('d0000000-0000-4000-8000-000000000002')$$, 2),
  ('begin_sync',         $$select public.begin_sync('manual', 'c0000000-0000-4000-8000-000000000001')$$, 2),
  ('rename_household',   $$select public.rename_household('b0000000-0000-4000-8000-000000000001', 'Renamed')$$, 3)
) as r(label, sql, min_rank)
cross join (values ('nora', 0), ('fern', 0), ('vic', 1), ('sam', 2), ('alex', 3)) as a(name, rank)
order by r.label, a.rank;

-- Linker-only RPCs (R4.3): assign needs the linker as editor or above; unassign
-- needs the linker with any role (06_household_hardening.sql covers a viewer).
select is(tests.can(x.actor, x.sql), x.expected, x.label)
from (values
  ('alex', $$select public.assign_account('acct-alex-private', 'c0000000-0000-4000-8000-000000000001')$$, 'ok', 'assign_account: owner + linker allowed'),
  ('sam',  $$select public.assign_account('acct-sam-new', 'c0000000-0000-4000-8000-000000000001')$$, 'ok', 'assign_account: editor + linker allowed'),
  ('sam',  $$select public.assign_account('acct-alex-private', 'c0000000-0000-4000-8000-000000000001')$$, '42501', 'assign_account: editor who is not the linker denied'),
  ('vic',  $$select public.assign_account('acct-vic-1', 'c0000000-0000-4000-8000-000000000001')$$, '42501', 'assign_account: viewer + linker denied'),
  ('nora', $$select public.assign_account('acct-alex-private', 'c0000000-0000-4000-8000-000000000001')$$, '42501', 'assign_account: non-member denied'),
  ('fern', $$select public.assign_account('acct-fern-ira', 'c0000000-0000-4000-8000-000000000001')$$, '42501', 'assign_account: former member + linker denied'),
  ('alex', $$select public.unassign_account('acct-alex-joint', 'b0000000-0000-4000-8000-000000000001')$$, 'ok', 'unassign_account: owner + linker allowed'),
  ('sam',  $$select public.unassign_account('acct-sam-joint', 'b0000000-0000-4000-8000-000000000001')$$, 'ok', 'unassign_account: editor + linker allowed'),
  ('sam',  $$select public.unassign_account('acct-alex-joint', 'b0000000-0000-4000-8000-000000000001')$$, '42501', 'unassign_account: editor who is not the linker denied'),
  ('alex', $$select public.unassign_account('acct-sam-joint', 'b0000000-0000-4000-8000-000000000001')$$, '42501', 'unassign_account: owner who is not the linker denied'),
  ('vic',  $$select public.unassign_account('acct-alex-joint', 'b0000000-0000-4000-8000-000000000001')$$, '42501', 'unassign_account: viewer who is not the linker denied'),
  ('nora', $$select public.unassign_account('acct-alex-joint', 'b0000000-0000-4000-8000-000000000001')$$, '42501', 'unassign_account: non-member denied'),
  ('alex', $$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-alex-joint', '[]', now())$$, '42501', 'replace_holdings: alex cannot call it (server only, D7)'),
  ('sam', $$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-alex-joint', '[]', now())$$, '42501', 'replace_holdings: sam cannot call it (server only, D7)'),
  ('vic', $$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-alex-joint', '[]', now())$$, '42501', 'replace_holdings: vic cannot call it (server only, D7)'),
  ('nora', $$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-alex-joint', '[]', now())$$, '42501', 'replace_holdings: nora cannot call it (server only, D7)'),
  ('service', $$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-alex-joint', '[]', now())$$, 'ok', 'replace_holdings: the server may, for the linker'),
  ('service', $$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-sam-joint', '[]', now())$$, '42501', 'replace_holdings: not for an account someone else linked'),
  ('nora', $$select public.create_household('Nora two')$$, 'ok', 'create_household: any signed-in user'),
  ('nora', $$select public.begin_sync('manual')$$, 'ok', 'begin_sync without a portfolio: any signed-in user, own logins')
) as x(actor, sql, expected, label);

-- anon can call no user RPC.
select is(tests.can('anon', x.sql), '42501', format('anon cannot call %s', x.label))
from (values
  ('create_household',   $$select public.create_household('x')$$),
  ('create_portfolio',   $$select public.create_portfolio('b0000000-0000-4000-8000-000000000001', 'x', '{"version": 1}')$$),
  ('save_portfolio',     $$select public.save_portfolio('c0000000-0000-4000-8000-000000000001', 0, '{"version": 1}', '{}')$$),
  ('assign_account',     $$select public.assign_account('acct-alex-private', 'c0000000-0000-4000-8000-000000000001')$$),
  ('replace_holdings',   $$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-alex-joint', '[]', now())$$),
  ('begin_sync',         $$select public.begin_sync('manual')$$),
  ('finish_sync',        $$select public.finish_sync('a0000000-0000-4000-8000-000000000001', 1, 'ok')$$)
) as x(label, sql);

-- ---------------------------------------------------------------------------
-- At most one portfolio per household; any number of households (spec §9)
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ select tests.exec_as('alex', $q$select public.assign_account('acct-alex-private', 'c0000000-0000-4000-8000-000000000001')$q$) $$,
  'assign an account to a portfolio in H'
);
select throws_ok(
  $$ select tests.exec_as('alex', $q$select public.assign_account('acct-alex-private', 'c0000000-0000-4000-8000-000000000002')$q$) $$,
  '23505', 'already_assigned',
  'the same account cannot go into a second portfolio of the same household'
);
select throws_ok(
  $$ insert into public.account_assignments (linked_account_id, household_id, portfolio_id)
     values ('acct-alex-private', 'b0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000002') $$,
  '23505', null,
  'the primary key enforces one portfolio per household even without the RPC'
);
select lives_ok(
  $$ select tests.exec_as('alex', $q$select public.assign_account('acct-alex-private', 'c0000000-0000-4000-8000-000000000004')$q$) $$,
  'the same account can be assigned in a second household'
);
select throws_ok(
  $$ insert into public.account_assignments (linked_account_id, household_id, portfolio_id)
     values ('acct-sam-new', 'b0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001') $$,
  '23503', null,
  'an assignment''s portfolio must belong to its household'
);
select is(
  (select owner_person_ids from public.account_assignments
   where linked_account_id = 'acct-alex-private' and household_id = 'b0000000-0000-4000-8000-000000000001'),
  array['d0000000-0000-4000-8000-000000000001']::uuid[],
  'R3.2: owner labels default to the linker'
);
select is(
  tests.rows_as('vic', $$select 1 from public.household_events where kind = 'account_assigned' and subject_id = 'acct-alex-private'$$),
  1,
  'assignments are logged in household_events, readable by members'
);
select throws_ok(
  $$ select tests.exec_as('alex', $q$select public.assign_account('acct-alex-roth', 'c0000000-0000-4000-8000-000000000002', array['d0000000-0000-4000-8000-000000000003']::uuid[])$q$) $$,
  '22023', 'unknown_person',
  'owner labels must be people of that household'
);

-- Move and map (R4.3, R4.4).
select lives_ok(
  $$ select tests.exec_as('sam', $q$select public.map_account('acct-alex-private', 'c0000000-0000-4000-8000-000000000001', 'account-9')$q$) $$,
  'any editor maps an assigned account'
);
select lives_ok(
  $$ select tests.exec_as('sam', $q$select public.move_account('acct-alex-private', 'c0000000-0000-4000-8000-000000000002')$q$) $$,
  'any editor moves an account between portfolios of the household'
);
select results_eq(
  $$ select portfolio_id, account_id from public.account_assignments
     where linked_account_id = 'acct-alex-private' and household_id = 'b0000000-0000-4000-8000-000000000001' $$,
  $$ values ('c0000000-0000-4000-8000-000000000002'::uuid, null::text) $$,
  'a move changes the portfolio and clears the mapping'
);
select throws_ok(
  $$ select tests.exec_as('sam', $q$select public.move_account('acct-sam-old', 'c0000000-0000-4000-8000-000000000001')$q$) $$,
  '22023', 'not_assigned',
  'move_account cannot add an account to a household'
);

-- ---------------------------------------------------------------------------
-- Duplicates (spec §9; spec-households R5)
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ insert into public.account_duplicates (household_id, linked_account_id, other_linked_account_id, status)
     values ('b0000000-0000-4000-8000-000000000001', 'acct-alex-joint', 'acct-alex-roth', 'suggested') $$,
  '23514', 'duplicate_same_login',
  'R5.1: duplicates from the same login are rejected'
);
select throws_ok(
  $$ insert into public.account_duplicates (household_id, linked_account_id, other_linked_account_id, status)
     values ('b0000000-0000-4000-8000-000000000001', 'acct-sam-joint', 'acct-sam-old', 'suggested') $$,
  '23503', null,
  'R5.2: a duplicate spanning households (one side not assigned here) is rejected'
);
select throws_ok(
  $$ insert into public.account_duplicates (household_id, linked_account_id, other_linked_account_id, status)
     values ('b0000000-0000-4000-8000-000000000001', 'acct-sam-joint', 'acct-alex-joint', 'suggested') $$,
  '23514', null,
  'a pair is stored once, in canonical order'
);

-- ---------------------------------------------------------------------------
-- save_portfolio: optimistic concurrency (spec §5.4, §9)
-- Two saves from the same seen revision: one wins, one gets a conflict. The
-- row lock (select ... for update) serializes truly concurrent calls; this
-- transaction runs them back to back.
-- ---------------------------------------------------------------------------
create temp table saves (n text primary key, result jsonb);

insert into saves select 'sam', tests.eval_as('sam',
  $$select public.save_portfolio('c0000000-0000-4000-8000-000000000001', 0, '{"version": 1, "who": "sam"}', '{}')$$)::jsonb;
insert into saves select 'alex', tests.eval_as('alex',
  $$select public.save_portfolio('c0000000-0000-4000-8000-000000000001', 0, '{"version": 1, "who": "alex"}', '{}')$$)::jsonb;

select is((select result from saves where n = 'sam'), '{"status": "ok", "revision": 1}'::jsonb,
  'first save from revision 0 wins');
select is((select result ->> 'status' from saves where n = 'alex'), 'conflict',
  'second save from revision 0 gets a conflict');
select is((select result -> 'portfolio' ->> 'revision' from saves where n = 'alex'), '1',
  'the conflict carries the current revision');
select is((select result -> 'portfolio' -> 'state' ->> 'who' from saves where n = 'alex'), 'sam',
  'the conflict carries the current state');
select is((select (result -> 'portfolio' ->> 'updated_by')::uuid from saves where n = 'alex'),
  'a0000000-0000-4000-8000-000000000002'::uuid,
  'the conflict says who saved (updated_by)');
select is((select state ->> 'who' from public.portfolios where id = 'c0000000-0000-4000-8000-000000000001'), 'sam',
  'the losing save wrote nothing');

select throws_ok(
  $$ select tests.eval_as('alex', $q$select public.save_portfolio('c0000000-0000-4000-8000-000000000001', 1, '{"version": 1, "who": "alex"}', '{"acct-sam-401k": "account-x"}')$q$) $$,
  '22023', 'not_assigned',
  'a mapping for an account not in this portfolio fails the whole save'
);
select is((select revision from public.portfolios where id = 'c0000000-0000-4000-8000-000000000001'), 1::bigint,
  'a failed save leaves the revision unchanged');
select is(
  tests.eval_as('alex', $$select public.save_portfolio('c0000000-0000-4000-8000-000000000001', 1, '{"version": 1, "who": "alex"}', '{"acct-alex-roth": "account-roth"}')$$)::jsonb,
  '{"status": "ok", "revision": 2}'::jsonb,
  'state and mappings save together'
);
select is(
  (select account_id from public.account_assignments
   where linked_account_id = 'acct-alex-roth' and household_id = 'b0000000-0000-4000-8000-000000000001'),
  'account-roth',
  'the mapping was applied in the same call'
);
select is(
  (select updated_by from public.portfolios where id = 'c0000000-0000-4000-8000-000000000001'),
  'a0000000-0000-4000-8000-000000000001'::uuid,
  'save_portfolio sets updated_by from the caller'
);
select throws_ok(
  $$ select tests.eval_as('alex', $q$select public.save_portfolio('c0000000-0000-4000-8000-000000000001', 2, '{"no": "version"}', '{}')$q$) $$,
  '22023', 'invalid_state',
  'a state without a version is rejected'
);

-- ---------------------------------------------------------------------------
-- replace_holdings: atomic, server only, the linker's accounts only (spec §9)
-- ---------------------------------------------------------------------------
select is(
  tests.eval_as('service', $$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-alex-joint',
    '[{"security_id": "SEC-2", "ticker": "TEST2", "units": 3, "market_value": 300, "price": 100},
      {"security_id": "CASH:USD", "market_value": 25}]', '2026-11-28T12:00:00Z')$$),
  '2',
  'replace_holdings stores the new set'
);
select results_eq(
  $$ select security_id, market_value, as_of from public.holdings
     where linked_account_id = 'acct-alex-joint' order by security_id $$,
  $$ values ('CASH:USD', 25::numeric, '2026-11-28T12:00:00Z'::timestamptz),
            ('SEC-2', 300::numeric, '2026-11-28T12:00:00Z'::timestamptz) $$,
  'the old holdings are gone and the new ones carry as_of'
);
select is(
  (select last_synced_at from public.linked_accounts where id = 'acct-alex-joint'), '2026-11-28T12:00:00Z'::timestamptz,
  'last_synced_at moves with the holdings'
);
select throws_ok(
  $$ select tests.eval_as('service', $q$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-alex-joint',
       '[{"security_id": "SEC-3", "market_value": 1}, {"security_id": "SEC-3", "market_value": 2}]', now())$q$) $$,
  '23505', null,
  'a bad row (duplicate security) fails the call'
);
select throws_ok(
  $$ select tests.eval_as('service', $q$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-alex-joint',
       '[{"security_id": "SEC-4", "market_value": 1}, {"security_id": "SEC-5"}]', now())$q$) $$,
  '23502', null,
  'a row without market_value fails the call'
);
select throws_ok(
  $$ select tests.eval_as('service', $q$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-alex-joint', '{"not": "an array"}', now())$q$) $$,
  '22023', 'invalid_rows',
  'rows must be an array'
);
select throws_ok(
  $$ select tests.eval_as('service', $q$select public.replace_holdings('a0000000-0000-4000-8000-000000000002', 'acct-alex-joint', '[]', now())$q$) $$,
  '42501', 'forbidden',
  'only the linker may replace holdings'
);
select throws_ok(
  $$ select tests.eval_as('service', $q$select public.replace_holdings('a0000000-0000-4000-8000-000000000001', 'acct-alex-joint', '[]', 'infinity')$q$) $$,
  '22023', 'invalid_as_of',
  'as_of must be a finite time'
);
select is(
  (select last_synced_at from public.linked_accounts where id = 'acct-alex-joint'), '2026-11-28T12:00:00Z'::timestamptz,
  'failed calls do not move last_synced_at'
);
select set_eq(
  $$ select security_id from public.holdings where linked_account_id = 'acct-alex-joint' $$,
  array['CASH:USD', 'SEC-2'],
  'failed calls left the previous holdings untouched (atomic)'
);

-- ---------------------------------------------------------------------------
-- Sync lease and cooldown (spec §4.2 sync_runs, §9; 20261207121100)
-- ---------------------------------------------------------------------------
-- now() is fixed for the whole transaction, so runs are moved back in time by
-- hand to step past the lease and the cooldown.
create temp table runs (n text primary key, result jsonb);
insert into runs select 'first', tests.eval_as('alex', $$select public.begin_sync('manual')$$)::jsonb;
insert into runs select 'again', tests.eval_as('alex', $$select public.begin_sync('auto_on_open')$$)::jsonb;

select is((select (result ->> 'is_new')::boolean from runs where n = 'first'), true, 'begin_sync starts a run');
select is((select (result ->> 'is_new')::boolean from runs where n = 'again'), false,
  'a second begin_sync returns the running run (the lease comes before the cooldown)');
select is((select result ->> 'run_id' from runs where n = 'again'), (select result ->> 'run_id' from runs where n = 'first'),
  'it is the same run');

update public.sync_runs set started_at = now() - interval '3 minutes', lease_expires_at = now() - interval '1 second'
where id = (select (result ->> 'run_id')::bigint from runs where n = 'first');
insert into runs select 'after_expiry', tests.eval_as('alex', $$select public.begin_sync('manual')$$)::jsonb;

select is((select (result ->> 'is_new')::boolean from runs where n = 'after_expiry'), true,
  'an expired lease does not block a new run');
select isnt((select result ->> 'run_id' from runs where n = 'after_expiry'), (select result ->> 'run_id' from runs where n = 'first'),
  'the new run is a different run');

-- finish_sync: server-only, for p_user_id's own running run.
select throws_ok(
  format($$ select tests.exec_as('alex', 'select public.finish_sync(''a0000000-0000-4000-8000-000000000001'', %s, ''ok'')') $$,
         (select result ->> 'run_id' from runs where n = 'after_expiry')),
  '42501', null,
  'a signed-in user cannot finish a run, not even their own (server only)'
);
select is((select status from public.sync_runs where id = (select (result ->> 'run_id')::bigint from runs where n = 'after_expiry')),
  'running', '... and the run is still running');
select throws_ok(
  format($$ select tests.exec_as('service', 'select public.finish_sync(''a0000000-0000-4000-8000-000000000002'', %s, ''error'')') $$,
         (select result ->> 'run_id' from runs where n = 'after_expiry')),
  '22023', 'run_not_running',
  'the server cannot finish a run for a user it is not'
);
select throws_ok(
  format($$ select tests.exec_as('service', 'select public.finish_sync(null, %s, ''error'')') $$,
         (select result ->> 'run_id' from runs where n = 'after_expiry')),
  '42501', 'forbidden',
  'finish_sync needs a user'
);
select lives_ok(
  format($$ select tests.exec_as('service', 'select public.finish_sync(''a0000000-0000-4000-8000-000000000001'', %s, ''ok'', 3, 6)') $$,
         (select result ->> 'run_id' from runs where n = 'after_expiry')),
  'finish_sync finishes the user''s run'
);
select results_eq(
  format($$ select status, accounts_synced, snaptrade_calls from public.sync_runs where id = %s $$,
         (select result ->> 'run_id' from runs where n = 'after_expiry')),
  $$ values ('ok'::text, 3, 6) $$,
  '... with its counts'
);
select throws_ok(
  format($$ select tests.exec_as('service', 'select public.finish_sync(''a0000000-0000-4000-8000-000000000001'', %s, ''ok'')') $$,
         (select result ->> 'run_id' from runs where n = 'after_expiry')),
  '22023', 'run_not_running',
  'a finished run cannot be finished again'
);
select throws_ok(
  format($$ select tests.exec_as('service', 'select public.finish_sync(''a0000000-0000-4000-8000-000000000001'', %s, ''error'', null, null, ''Some message with spaces'')') $$,
         (select result ->> 'run_id' from runs where n = 'first')),
  '23514', null,
  'sync_runs.error_code accepts codes only, never free text'
);

-- Cooldown: the last run (after_expiry) started "now" and is finished.
select throws_ok(
  $$ select tests.exec_as('alex', $q$select public.begin_sync('manual')$q$) $$,
  'P0001', 'sync_cooldown',
  'a manual sync within 60 seconds of the last one is refused'
);
select throws_ok(
  $$ select tests.exec_as('alex', $q$select public.begin_sync('auto_on_open')$q$) $$,
  'P0001', 'sync_cooldown',
  'so is an automatic one'
);
select is(tests.can('sam', $$select public.begin_sync('manual')$$), 'ok', 'the cooldown is per user');

update public.sync_runs set started_at = now() - interval '5 minutes'
where user_id = 'a0000000-0000-4000-8000-000000000001'; -- every one of alex's runs
select throws_ok(
  $$ select tests.exec_as('alex', $q$select public.begin_sync('auto_on_open')$q$) $$,
  'P0001', 'sync_cooldown',
  'an automatic sync within 15 minutes of the last one is refused'
);
select is(tests.can('alex', $$select public.begin_sync('manual')$$), 'ok', 'a manual one after 60 seconds may start');

update public.sync_runs set started_at = now() - interval '16 minutes'
where user_id = 'a0000000-0000-4000-8000-000000000001';
select is(tests.can('alex', $$select public.begin_sync('auto_on_open')$$), 'ok', 'an automatic one after 15 minutes may start');

select throws_ok(
  $$ select tests.exec_as('alex', $q$select public.begin_sync('cron')$q$) $$,
  '22023', 'invalid_trigger',
  'cron runs are not started with a user token'
);

-- ---------------------------------------------------------------------------
-- The alert cron's run (M6c; 20261210120000_alert_cron.sql)
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select tests.exec_as('sam', $q$select public.begin_cron_sync('a0000000-0000-4000-8000-000000000002')$q$) $$,
  '42501', null,
  'a signed-in user cannot start a cron run, not even for themselves (server only)'
);
select throws_ok(
  $$ select tests.exec_as('service', $q$select public.begin_cron_sync(null)$q$) $$,
  '42501', 'forbidden',
  'begin_cron_sync needs a user'
);
insert into runs select 'cron', tests.eval_as('service', $$select public.begin_cron_sync('a0000000-0000-4000-8000-000000000002')$$)::jsonb;
insert into runs select 'cron_again', tests.eval_as('service', $$select public.begin_cron_sync('a0000000-0000-4000-8000-000000000002')$$)::jsonb;
select is((select (result ->> 'is_new')::boolean from runs where n = 'cron'), true, 'begin_cron_sync starts a run');
select results_eq(
  $$ select user_id, trigger, status, portfolio_id from public.sync_runs
     where id = (select (result ->> 'run_id')::bigint from runs where n = 'cron') $$,
  $$ values ('a0000000-0000-4000-8000-000000000002'::uuid, 'cron'::text, 'running'::text, null::uuid) $$,
  '... for that user, marked cron, with a lease'
);
select is((select (result ->> 'is_new')::boolean from runs where n = 'cron_again'), false,
  'a second begin_cron_sync returns the running run');
select is(tests.eval_as('sam', $$select (public.begin_sync('manual') ->> 'is_new')$$), 'false',
  'the user''s own sync sees the cron''s run as in progress (one lease per user)');
select lives_ok(
  format($$ select tests.exec_as('service', 'select public.finish_sync(''a0000000-0000-4000-8000-000000000002'', %s, ''ok'', 1, 4)') $$,
         (select result ->> 'run_id' from runs where n = 'cron')),
  'the server finishes the cron run'
);
select is(tests.can('alex', $$update public.alert_checks set last_failure_notified_at = now()$$), '42501',
  'a user cannot write when the failure email last went out');

-- ---------------------------------------------------------------------------
-- Owner labels
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select tests.exec_as('alex', $q$select public.add_person('b0000000-0000-4000-8000-000000000001', 'Nora', 'a0000000-0000-4000-8000-000000000004')$q$) $$,
  '22023', 'not_a_member',
  'a person can be tied only to a member of the household'
);
select lives_ok(
  $$ select tests.exec_as('sam', $q$select public.set_account_owners('acct-sam-401k', 'b0000000-0000-4000-8000-000000000001', array['d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000002']::uuid[])$q$) $$,
  'an editor sets joint owner labels'
);
select lives_ok(
  $$ select tests.exec_as('sam', $q$select public.remove_person('d0000000-0000-4000-8000-000000000001')$q$) $$,
  'an editor removes a person'
);
select is(
  (select owner_person_ids from public.account_assignments
   where linked_account_id = 'acct-sam-401k' and household_id = 'b0000000-0000-4000-8000-000000000001'),
  array['d0000000-0000-4000-8000-000000000002']::uuid[],
  'removing a person removes their label from assignments in the same call'
);

-- ---------------------------------------------------------------------------
-- Profiles and alert settings: the direct writes the spec allows
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ select tests.exec_as('alex', $q$update public.profiles set display_name = 'Alex B', terms_version = '2026-11'$q$) $$,
  'a user updates their own profile'
);
select isnt((select terms_accepted_at from public.profiles where user_id = 'a0000000-0000-4000-8000-000000000001'), null,
  'accepting terms stamps terms_accepted_at');
select is((select display_name from public.profiles where user_id = 'a0000000-0000-4000-8000-000000000002'), 'sam',
  'an update touches only the caller''s own profile');

select lives_ok(
  $$ select tests.exec_as('alex', $q$insert into public.alert_checks (portfolio_id, schedule, day) values ('c0000000-0000-4000-8000-000000000002', 'weekly', 1)$q$) $$,
  'a member adds an alert for a portfolio in their household'
);
select is(
  (select count(*)::integer from public.alert_checks
   where user_id = 'a0000000-0000-4000-8000-000000000001' and portfolio_id = 'c0000000-0000-4000-8000-000000000002'),
  1,
  'the new alert belongs to the caller (user_id defaults to auth.uid())'
);
select throws_ok(
  $$ select tests.exec_as('alex', $q$insert into public.alert_checks (portfolio_id, schedule) values ('c0000000-0000-4000-8000-000000000002', 'daily')$q$) $$,
  '23505', null,
  'one alert per user per portfolio'
);
select throws_ok(
  $$ select tests.exec_as('alex', $q$insert into public.alert_checks (portfolio_id, schedule) values ('c0000000-0000-4000-8000-000000000003', 'daily')$q$) $$,
  '42501', null,
  'no alert for a portfolio outside your households'
);
select throws_ok(
  $$ select tests.exec_as('alex', $q$insert into public.alert_checks (user_id, portfolio_id, schedule) values ('a0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000001', 'daily')$q$) $$,
  '42501', null,
  'no alert on someone else''s behalf'
);
select is(
  tests.rows_as('sam', $$select 1 from public.alert_checks where user_id = 'a0000000-0000-4000-8000-000000000001'$$),
  0,
  'members do not see each other''s alerts'
);
select lives_ok(
  $$ select tests.exec_as('sam', $q$update public.alert_checks set enabled = false where user_id = 'a0000000-0000-4000-8000-000000000001'$q$) $$,
  'an update of someone else''s alert runs but matches nothing'
);
select is(
  (select bool_and(enabled) from public.alert_checks where user_id = 'a0000000-0000-4000-8000-000000000001'),
  true,
  'someone else''s alerts are unchanged'
);

-- ---------------------------------------------------------------------------
-- Owners and household lifecycle (R1.3, R8.3)
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ delete from public.household_members
     where household_id = 'b0000000-0000-4000-8000-000000000001' and user_id = 'a0000000-0000-4000-8000-000000000001' $$,
  '23514', 'last_owner',
  'R1.3: the last owner cannot leave a household that has other members'
);
select throws_ok(
  $$ update public.household_members set role = 'editor'
     where household_id = 'b0000000-0000-4000-8000-000000000001' and user_id = 'a0000000-0000-4000-8000-000000000001' $$,
  '23514', 'last_owner',
  'R1.3: the last owner cannot be demoted'
);
update public.household_members set role = 'owner'
where household_id = 'b0000000-0000-4000-8000-000000000001' and user_id = 'a0000000-0000-4000-8000-000000000002';
select lives_ok(
  $$ update public.household_members set role = 'editor'
     where household_id = 'b0000000-0000-4000-8000-000000000001' and user_id = 'a0000000-0000-4000-8000-000000000001' $$,
  'an owner can step down once another owner exists'
);

create temp table made (n text primary key, id uuid);
insert into made select 'nora', tests.eval_as('nora', $$select public.create_household('Nora test')$$)::uuid;
select is(
  (select role from public.household_members m join made on made.id = m.household_id
   where made.n = 'nora' and m.user_id = 'a0000000-0000-4000-8000-000000000004'),
  'owner',
  'create_household makes the caller its owner'
);
select is(
  (select count(*)::integer from public.household_people hp join made on made.id = hp.household_id where made.n = 'nora'),
  1,
  'create_household adds a person for the caller'
);
delete from public.household_members where household_id = (select id from made where n = 'nora');
select is(
  (select count(*)::integer from public.households where id = (select id from made where n = 'nora')),
  0,
  'when the last member leaves, the household is deleted'
);

-- Deleting a Drift user removes their memberships, their linked accounts from
-- shared households, and households where they were the only member (§5.8).
update public.household_members set role = 'owner'
where household_id = 'b0000000-0000-4000-8000-000000000001' and user_id = 'a0000000-0000-4000-8000-000000000001';
delete from auth.users where id = 'a0000000-0000-4000-8000-000000000002';
select is(
  (select count(*)::integer from public.households where id = 'b0000000-0000-4000-8000-000000000002'),
  0,
  'deleting a user deletes the households where they were the only member'
);
select is(
  (select count(*)::integer from public.account_assignments
   where household_id = 'b0000000-0000-4000-8000-000000000001' and linked_account_id like 'acct-sam-%'),
  0,
  'deleting a user unassigns their linked accounts from shared households'
);
select is(
  (select count(*)::integer from public.household_members where household_id = 'b0000000-0000-4000-8000-000000000001'),
  2,
  'the shared household keeps its other members'
);

select * from finish();
rollback;
