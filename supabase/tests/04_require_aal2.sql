-- MFA enforced by the database (migration 20261130120000_require_aal2.sql;
-- #272, spec-account-linking §5.1, D5). A user with a verified factor needs an
-- aal2 session to read or write anything; users without one work at aal1.
--
-- Actors:
--   plain    no factor                  aal1 works
--   pending  an unverified factor only  aal1 works (enrolment never finished)
--   tess     a verified TOTP factor     aal1 (or no aal claim) sees nothing and
--                                       can change nothing; aal2 works
-- Plus catalog checks, so a future table or RPC can't skip the requirement.
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Catalog: every table and RPC authenticated can reach is covered
-- ---------------------------------------------------------------------------
create temp view authenticated_tables as
  select c.relname::text as tbl
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p')
    and (
      has_any_column_privilege('authenticated', c.oid, 'SELECT')
      or has_any_column_privilege('authenticated', c.oid, 'INSERT')
      or has_any_column_privilege('authenticated', c.oid, 'UPDATE')
      or has_table_privilege('authenticated', c.oid, 'DELETE')
      or has_table_privilege('authenticated', c.oid, 'TRUNCATE')
      or exists (
        select 1 from pg_policies p
        where p.schemaname = 'public' and p.tablename = c.relname
          and p.roles && array['authenticated', 'public']::name[]
      )
    );

select is(
  (select count(*)::integer from authenticated_tables), 15,
  'authenticated can reach the 15 user-facing tables (so the next check is not vacuous)'
);

select is_empty(
  $$ select a.tbl from authenticated_tables a
     where not exists (
       select 1 from pg_policies p
       where p.schemaname = 'public' and p.tablename = a.tbl
         and p.permissive = 'RESTRICTIVE'
         and p.cmd = 'ALL'
         and p.roles = array['authenticated']::name[]
         and p.qual ~ 'private\.mfa_satisfied\(\)'
         and p.with_check ~ 'private\.mfa_satisfied\(\)'
     ) $$,
  'every public table authenticated can reach has the restrictive MFA policy (for all, using and with check)'
);

select is_empty(
  $$ select p.proname::text
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prosecdef
       and has_function_privilege('authenticated', p.oid, 'EXECUTE')
       and p.prosrc !~ 'private\.require_uid\(\)' $$,
  'every security-definer RPC authenticated can call goes through private.require_uid() (the MFA check)'
);

select is(
  (select p.prosecdef from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'private' and p.proname = 'mfa_satisfied'),
  true,
  'private.mfa_satisfied is security definer (it reads auth.mfa_factors)'
);
select is(has_function_privilege('anon', 'private.mfa_satisfied()', 'EXECUTE'), false,
  'anon cannot execute private.mfa_satisfied');

-- ---------------------------------------------------------------------------
-- Helpers (exist only inside this transaction)
-- ---------------------------------------------------------------------------
create schema tests;

create table tests.actors (name text primary key, id uuid);
insert into tests.actors (name, id) values
  ('tess',    'a0000000-0000-4000-8000-000000000041'),
  ('plain',   'a0000000-0000-4000-8000-000000000042'),
  ('pending', 'a0000000-0000-4000-8000-000000000043');

-- Switch to an actor's role and JWT claims (aal null = no aal claim at all).
-- session_id is the actor's user ID, a live session the fixture adds.
create function tests.act_as(p_actor text, p_aal text) returns void language plpgsql as $$
declare
  v_id uuid;
begin
  select a.id into strict v_id from tests.actors a where a.name = p_actor;
  perform set_config(
    'request.jwt.claims',
    json_strip_nulls(json_build_object('sub', v_id, 'role', 'authenticated', 'aal', p_aal, 'session_id', v_id))::text,
    true
  );
  perform set_config('request.jwt.claim.sub', v_id::text, true);
  set local role authenticated;
end;
$$;

-- Runs a single-value query as an actor at an assurance level and returns the
-- value as text, or 'error <sqlstate> <message>'. Always rolled back (role and
-- claims included), so checks don't affect each other.
create function tests.try_as(p_actor text, p_aal text, p_sql text) returns text language plpgsql as $$
declare
  v text;
begin
  begin
    perform tests.act_as(p_actor, p_aal);
    execute p_sql into v;
    raise exception 'rollback' using errcode = 'TSTOK';
  exception
    when sqlstate 'TSTOK' then
      null;
    when others then
      v := 'error ' || sqlstate || ' ' || sqlerrm;
  end;
  return v;
end;
$$;

-- ---------------------------------------------------------------------------
-- Fixture (synthetic). Each actor owns a household with one portfolio; tess
-- also has a row in every other user-readable table.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email)
select a.id, a.name || '@example.test' from tests.actors a;
insert into auth.sessions (id, user_id)
select a.id, a.id from tests.actors a;

insert into public.households (id, name, created_by) values
  ('b0000000-0000-4000-8000-000000000041', 'Tess', 'a0000000-0000-4000-8000-000000000041'),
  ('b0000000-0000-4000-8000-000000000042', 'Plain', 'a0000000-0000-4000-8000-000000000042'),
  ('b0000000-0000-4000-8000-000000000043', 'Pending', 'a0000000-0000-4000-8000-000000000043');

insert into public.household_members (household_id, user_id, role, display_name) values
  ('b0000000-0000-4000-8000-000000000041', 'a0000000-0000-4000-8000-000000000041', 'owner', 'Tess'),
  ('b0000000-0000-4000-8000-000000000042', 'a0000000-0000-4000-8000-000000000042', 'owner', 'Plain'),
  ('b0000000-0000-4000-8000-000000000043', 'a0000000-0000-4000-8000-000000000043', 'owner', 'Pending');

insert into public.household_people (id, household_id, name, user_id) values
  ('d0000000-0000-4000-8000-000000000041', 'b0000000-0000-4000-8000-000000000041', 'Tess', 'a0000000-0000-4000-8000-000000000041');

insert into public.household_events (household_id, actor_id, kind, subject_id) values
  ('b0000000-0000-4000-8000-000000000041', 'a0000000-0000-4000-8000-000000000041', 'member_joined', null);

insert into public.portfolios (id, household_id, name, state, schema_version) values
  ('c0000000-0000-4000-8000-000000000041', 'b0000000-0000-4000-8000-000000000041', 'Tess', '{"version": 1}', 1),
  ('c0000000-0000-4000-8000-000000000042', 'b0000000-0000-4000-8000-000000000042', 'Plain', '{"version": 1}', 1),
  ('c0000000-0000-4000-8000-000000000043', 'b0000000-0000-4000-8000-000000000043', 'Pending', '{"version": 1}', 1);

insert into public.brokerage_logins (id, user_id, institution, status) values
  ('login-tess-1', 'a0000000-0000-4000-8000-000000000041', 'Brokerage A', 'ok'),
  ('login-tess-2', 'a0000000-0000-4000-8000-000000000041', 'Brokerage B', 'ok');

insert into public.linked_accounts (id, login_id, user_id, institution, name, mask) values
  ('acct-tess-1', 'login-tess-1', 'a0000000-0000-4000-8000-000000000041', 'Brokerage A', 'Taxable', '0001'),
  ('acct-tess-2', 'login-tess-2', 'a0000000-0000-4000-8000-000000000041', 'Brokerage B', 'Taxable', '0001');

insert into public.account_assignments (linked_account_id, household_id, portfolio_id) values
  ('acct-tess-1', 'b0000000-0000-4000-8000-000000000041', 'c0000000-0000-4000-8000-000000000041'),
  ('acct-tess-2', 'b0000000-0000-4000-8000-000000000041', 'c0000000-0000-4000-8000-000000000041');

insert into public.account_duplicates (household_id, linked_account_id, other_linked_account_id, status) values
  ('b0000000-0000-4000-8000-000000000041', 'acct-tess-1', 'acct-tess-2', 'suggested');

insert into public.holdings (linked_account_id, security_id, ticker, kind, units, market_value, as_of) values
  ('acct-tess-1', 'SEC-1', 'TEST1', 'etf', 10, 1000, now()),
  ('acct-tess-2', 'SEC-1', 'TEST1', 'etf', 10, 1000, now());

-- Started an hour ago, so begin_sync's cooldown (20261207121100) doesn't apply.
insert into public.sync_runs (user_id, trigger, started_at, lease_expires_at, status) values
  ('a0000000-0000-4000-8000-000000000041', 'manual', now() - interval '1 hour', now() - interval '58 minutes', 'ok');

insert into public.portfolio_snapshots (portfolio_id, snapshot_date, taken_at, source, classes, in_band, engine_sha) values
  ('c0000000-0000-4000-8000-000000000041', '2026-11-27', now(), 'cron', '{}', true, 'test-sha');

insert into public.alert_checks (user_id, portfolio_id, schedule) values
  ('a0000000-0000-4000-8000-000000000041', 'c0000000-0000-4000-8000-000000000041', 'daily');

insert into public.referral_codes (code, user_id) values ('TESSCODE', 'a0000000-0000-4000-8000-000000000041');

-- Factors. The secret is a synthetic placeholder.
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret) values
  ('e0000000-0000-4000-8000-000000000041', 'a0000000-0000-4000-8000-000000000041', 'Phone', 'totp', 'verified', now(), now(), 'SYNTHETICTESTSECRET'),
  ('e0000000-0000-4000-8000-000000000043', 'a0000000-0000-4000-8000-000000000043', 'Phone', 'totp', 'unverified', now(), now(), 'SYNTHETICTESTSECRET');

-- ---------------------------------------------------------------------------
-- Reads: tess at aal1 sees nothing in any table; at aal2 she sees her rows
-- ---------------------------------------------------------------------------
select is(
  tests.try_as('tess', s.aal, 'select count(*) from (' || r.sql || ') q'),
  case when s.aal = 'aal2' then r.expected else 0 end::text,
  format('tess (verified factor) at %s sees %s %s row(s)',
         coalesce(s.aal, 'no aal claim'), case when s.aal = 'aal2' then r.expected else 0 end, r.tbl)
)
from (values
  ('households',          $$select 1 from public.households where id = 'b0000000-0000-4000-8000-000000000041'$$, 1),
  ('household_members',   $$select 1 from public.household_members where household_id = 'b0000000-0000-4000-8000-000000000041'$$, 1),
  ('profiles',            $$select 1 from public.profiles where user_id = 'a0000000-0000-4000-8000-000000000041'$$, 1),
  ('household_people',    $$select 1 from public.household_people where household_id = 'b0000000-0000-4000-8000-000000000041'$$, 1),
  ('household_events',    $$select 1 from public.household_events where household_id = 'b0000000-0000-4000-8000-000000000041'$$, 1),
  ('portfolios',          $$select 1 from public.portfolios where household_id = 'b0000000-0000-4000-8000-000000000041'$$, 1),
  ('brokerage_logins',    $$select 1 from public.brokerage_logins where user_id = 'a0000000-0000-4000-8000-000000000041'$$, 2),
  ('linked_accounts',     $$select 1 from public.linked_accounts where user_id = 'a0000000-0000-4000-8000-000000000041'$$, 2),
  ('account_assignments', $$select 1 from public.account_assignments where household_id = 'b0000000-0000-4000-8000-000000000041'$$, 2),
  ('account_duplicates',  $$select 1 from public.account_duplicates where household_id = 'b0000000-0000-4000-8000-000000000041'$$, 1),
  ('holdings',            $$select 1 from public.holdings where linked_account_id in ('acct-tess-1', 'acct-tess-2')$$, 2),
  ('sync_runs',           $$select 1 from public.sync_runs where user_id = 'a0000000-0000-4000-8000-000000000041'$$, 1),
  ('portfolio_snapshots', $$select 1 from public.portfolio_snapshots where portfolio_id = 'c0000000-0000-4000-8000-000000000041'$$, 1),
  ('alert_checks',        $$select 1 from public.alert_checks where user_id = 'a0000000-0000-4000-8000-000000000041'$$, 1),
  ('referral_codes',      $$select 1 from public.referral_codes where user_id = 'a0000000-0000-4000-8000-000000000041'$$, 1)
) as r(tbl, sql, expected)
cross join (values ('aal1'), (null), ('aal2')) as s(aal)
order by r.tbl, s.aal nulls first;

-- ---------------------------------------------------------------------------
-- Who may work: (a) no factor at aal1, (c) verified factor at aal2,
-- (d) unverified factor at aal1. Same checks for each.
-- ---------------------------------------------------------------------------
select is(tests.try_as(w.actor, w.aal, c.sql), c.expected, format('%s at %s: %s', w.actor, w.aal, c.label))
from (values
  ('plain', 'aal1', 'b0000000-0000-4000-8000-000000000042', 'c0000000-0000-4000-8000-000000000042', 'a0000000-0000-4000-8000-000000000042'),
  ('tess', 'aal2', 'b0000000-0000-4000-8000-000000000041', 'c0000000-0000-4000-8000-000000000041', 'a0000000-0000-4000-8000-000000000041'),
  ('pending', 'aal1', 'b0000000-0000-4000-8000-000000000043', 'c0000000-0000-4000-8000-000000000043', 'a0000000-0000-4000-8000-000000000043')
) as w(actor, aal, household_id, portfolio_id, user_id)
cross join lateral (values
  ('reads own portfolio',
   format($$select count(*) from public.portfolios where id = %L$$, w.portfolio_id), '1'),
  ('updates own profile',
   format($$with u as (update public.profiles set display_name = 'Renamed' where user_id = %L returning 1) select count(*) from u$$, w.user_id), '1'),
  -- Tess already has an alert for her portfolio, and there is one per user per portfolio: hers is replaced.
  ('saves an alert setting',
   format($$with i as (insert into public.alert_checks (portfolio_id, schedule) values (%L, 'weekly')
     on conflict (user_id, portfolio_id) do update set schedule = excluded.schedule returning 1) select count(*) from i$$, w.portfolio_id), '1'),
  ('calls save_portfolio',
   format($$select public.save_portfolio(%L, 0, '{"version": 1}', '{}') ->> 'status'$$, w.portfolio_id), 'ok'),
  ('calls create_portfolio',
   format($$select (public.create_portfolio(%L, 'Another', '{"version": 1}') is not null)::text$$, w.household_id), 'true'),
  ('calls begin_sync',
   $$select (public.begin_sync('manual') ->> 'is_new')$$, 'true')
) as c(label, sql, expected)
order by w.actor, c.label;

-- ---------------------------------------------------------------------------
-- (b) verified factor at aal1: writes blocked
-- ---------------------------------------------------------------------------
select is(
  tests.try_as('tess', 'aal1',
    $$with u as (update public.profiles set display_name = 'Renamed' where user_id = 'a0000000-0000-4000-8000-000000000041' returning 1) select count(*) from u$$),
  '0', 'tess at aal1: a profile update changes no rows'
);
select is(
  tests.try_as('tess', 'aal1',
    $$with u as (update public.alert_checks set enabled = false where user_id = 'a0000000-0000-4000-8000-000000000041' returning 1) select count(*) from u$$),
  '0', 'tess at aal1: an alert-setting update changes no rows'
);
select is(
  tests.try_as('tess', 'aal1',
    $$with d as (delete from public.alert_checks where user_id = 'a0000000-0000-4000-8000-000000000041' returning 1) select count(*) from d$$),
  '0', 'tess at aal1: an alert-setting delete removes no rows'
);
select matches(
  tests.try_as('tess', 'aal1',
    $$with i as (insert into public.alert_checks (portfolio_id, schedule) values ('c0000000-0000-4000-8000-000000000041', 'weekly') returning 1) select count(*) from i$$),
  '^error 42501 ', 'tess at aal1: inserting an alert setting fails row-level security (42501)'
);
select is(
  (select count(*)::integer from public.alert_checks where user_id = 'a0000000-0000-4000-8000-000000000041' and enabled),
  1, 'tess''s alert setting is untouched'
);

-- Every user RPC refuses with 'mfa_required' (checked before any argument, so
-- placeholder arguments are enough), with and without an aal claim.
select is(
  tests.try_as('tess', s.aal, 'select ''called'' from (select ' || f.sql || ' as r) q'),
  'error 42501 mfa_required',
  format('tess at %s: %s raises mfa_required', coalesce(s.aal, 'no aal claim'), f.fn)
)
from (values
  ('create_household',   $$public.create_household('New')$$),
  ('rename_household',   $$public.rename_household('b0000000-0000-4000-8000-000000000041', 'New')$$),
  ('add_person',         $$public.add_person('b0000000-0000-4000-8000-000000000041', 'New')$$),
  ('rename_person',      $$public.rename_person('d0000000-0000-4000-8000-000000000041', 'New')$$),
  ('remove_person',      $$public.remove_person('d0000000-0000-4000-8000-000000000041')$$),
  ('create_portfolio',   $$public.create_portfolio('b0000000-0000-4000-8000-000000000041', 'New', '{"version": 1}')$$),
  ('rename_portfolio',   $$public.rename_portfolio('c0000000-0000-4000-8000-000000000041', 'New')$$),
  ('delete_portfolio',   $$public.delete_portfolio('c0000000-0000-4000-8000-000000000041')$$),
  ('save_portfolio',     $$public.save_portfolio('c0000000-0000-4000-8000-000000000041', 0, '{"version": 1}', '{}')$$),
  ('assign_account',     $$public.assign_account('acct-tess-1', 'c0000000-0000-4000-8000-000000000041')$$),
  ('unassign_account',   $$public.unassign_account('acct-tess-1', 'b0000000-0000-4000-8000-000000000041')$$),
  ('move_account',       $$public.move_account('acct-tess-1', 'c0000000-0000-4000-8000-000000000041')$$),
  ('map_account',        $$public.map_account('acct-tess-1', 'c0000000-0000-4000-8000-000000000041', 'acct-a')$$),
  ('set_account_owners', $$public.set_account_owners('acct-tess-1', 'b0000000-0000-4000-8000-000000000041', '{}')$$),
  ('begin_sync',         $$public.begin_sync('manual')$$),
  -- finish_sync is server-only since 20261207121100 (no longer a user RPC).
  ('require_session',    $$public.require_session()$$),
  ('deletion_blockers',  $$public.deletion_blockers()$$),
  ('set_member_role',    $$public.set_member_role('b0000000-0000-4000-8000-000000000041', 'a0000000-0000-4000-8000-000000000041', 'owner')$$),
  ('delete_household',   $$public.delete_household('b0000000-0000-4000-8000-000000000041')$$),
  ('accept_invite',      $$public.accept_invite(repeat('a', 64))$$)
) as f(fn, sql)
cross join (values ('aal1'), (null)) as s(aal)
order by f.fn, s.aal nulls first;

select is(
  (select count(*)::integer from public.holdings where linked_account_id = 'acct-tess-1'),
  1, 'tess''s holdings are untouched'
);

-- The keep-alive ping still answers (it reads no data).
select is(tests.try_as('tess', 'aal1', 'select public.health_ping()'), 'true',
  'tess at aal1: health_ping still answers');

-- Once she steps up, the same RPC works.
select is(
  tests.try_as('tess', 'aal2', $$select 'called' from (select public.rename_household('b0000000-0000-4000-8000-000000000041', 'New') as r) q$$),
  'called', 'tess at aal2: rename_household works'
);

select * from finish();
rollback;
