-- Signed-out and revoked sessions lose access at once (migration
-- 20261207121000_require_live_session.sql; security audit S5). A user JWT works
-- only while its session_id claim names the caller's row in auth.sessions.
--
-- Actors (no MFA factor, so only the session check is in play):
--   lena  a live session, and a second session that is deleted (signed out)
--   otto  a live session of his own
-- Plus catalog checks, so a future table can't skip the requirement.
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Catalog: every table authenticated can reach has the policy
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
         and p.qual ~ 'private\.session_live\(\)'
         and p.with_check ~ 'private\.session_live\(\)'
     ) $$,
  'every public table authenticated can reach has the restrictive live-session policy (for all, using and with check)'
);

select ok(
  (select p.prosrc ~ 'private\.session_live\(\)' from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'private' and p.proname = 'require_uid'),
  'private.require_uid() checks the session (so every user RPC and require_session do)'
);

select is(
  (select p.prosecdef from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'private' and p.proname = 'session_live'),
  true,
  'private.session_live is security definer (it reads auth.sessions)'
);
select is(has_function_privilege('anon', 'private.session_live()', 'EXECUTE'), false,
  'anon cannot execute private.session_live');
select is(has_function_privilege('service_role', 'private.session_live()', 'EXECUTE'), false,
  'service_role cannot execute private.session_live');

-- ---------------------------------------------------------------------------
-- Helpers (exist only inside this transaction)
-- ---------------------------------------------------------------------------
create schema tests;

create table tests.actors (name text primary key, id uuid);
insert into tests.actors (name, id) values
  ('lena', 'a0000000-0000-4000-8000-000000000061'),
  ('otto', 'a0000000-0000-4000-8000-000000000062');

-- Runs a single-value query as an actor with the given session_id claim (null =
-- no session_id claim at all) and returns the value as text, or
-- 'error <sqlstate> <message>'. Always rolled back (role and claims included).
create function tests.try_as(p_actor text, p_session text, p_sql text) returns text language plpgsql as $$
declare
  v_id uuid;
  v text;
begin
  select a.id into strict v_id from tests.actors a where a.name = p_actor;
  begin
    perform set_config(
      'request.jwt.claims',
      json_strip_nulls(json_build_object('sub', v_id, 'role', 'authenticated', 'aal', 'aal1', 'session_id', p_session))::text,
      true
    );
    perform set_config('request.jwt.claim.sub', v_id::text, true);
    set local role authenticated;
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

-- The same, as service_role with a service-role JWT (no sub, no session_id).
create function tests.try_service(p_sql text) returns text language plpgsql as $$
declare
  v text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
    perform set_config('request.jwt.claim.sub', '', true);
    set local role service_role;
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
-- Fixture (synthetic). The sign-up trigger gives each user a profile and a
-- personal household. lena signs in twice, then signs out of the second session.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email)
select a.id, a.name || '@example.test' from tests.actors a;

insert into auth.sessions (id, user_id) values
  ('f0000000-0000-4000-8000-000000000061', 'a0000000-0000-4000-8000-000000000061'),
  ('f0000000-0000-4000-8000-000000000071', 'a0000000-0000-4000-8000-000000000061'),
  ('f0000000-0000-4000-8000-000000000062', 'a0000000-0000-4000-8000-000000000062');

insert into public.portfolios (id, household_id, name, state, schema_version)
select 'c0000000-0000-4000-8000-000000000061', m.household_id, 'Lena', '{"version": 1}', 1
from public.household_members m
where m.user_id = 'a0000000-0000-4000-8000-000000000061';

insert into public.alert_checks (user_id, portfolio_id, schedule) values
  ('a0000000-0000-4000-8000-000000000061', 'c0000000-0000-4000-8000-000000000061', 'daily');

-- Signing out deletes the session row (Auth's /logout does the same).
delete from auth.sessions where id = 'f0000000-0000-4000-8000-000000000071';

-- The cases: a live session, then every way a token can name no live session.
create temp table cases (label text, session text, live boolean);
insert into cases values
  ('a live session',                         'f0000000-0000-4000-8000-000000000061', true),
  ('a signed-out (deleted) session',         'f0000000-0000-4000-8000-000000000071', false),
  ('no session_id claim',                    null,                                   false),
  ('another user''s live session',           'f0000000-0000-4000-8000-000000000062', false),
  ('a session_id that is not a UUID',        'not-a-uuid',                           false),
  ('a session_id that never existed',        'f0000000-0000-4000-8000-0000000000ff', false);

-- ---------------------------------------------------------------------------
-- RPCs: require_session (the linking routes' check) and a user RPC
-- ---------------------------------------------------------------------------
select is(
  tests.try_as('lena', c.session, 'select public.require_session()::text'),
  case when c.live then 'a0000000-0000-4000-8000-000000000061' else 'error 42501 not_authenticated' end,
  'lena with ' || c.label || ': require_session ' || case when c.live then 'returns her ID' else 'raises not_authenticated' end
)
from cases c;

select is(
  tests.try_as('lena', c.session, $$select (public.create_household('Another') is not null)::text$$),
  case when c.live then 'true' else 'error 42501 not_authenticated' end,
  'lena with ' || c.label || ': create_household ' || case when c.live then 'works' else 'raises not_authenticated' end
)
from cases c;

-- ---------------------------------------------------------------------------
-- Tables: reads, updates, deletes and inserts through RLS
-- ---------------------------------------------------------------------------
select is(
  tests.try_as('lena', c.session,
    $$select count(*) from public.profiles where user_id = 'a0000000-0000-4000-8000-000000000061'$$),
  case when c.live then '1' else '0' end,
  'lena with ' || c.label || ': sees ' || case when c.live then 'her' else 'no' end || ' profile'
)
from cases c;

select is(
  tests.try_as('lena', c.session,
    $$select count(*) from public.portfolios where id = 'c0000000-0000-4000-8000-000000000061'$$),
  case when c.live then '1' else '0' end,
  'lena with ' || c.label || ': sees ' || case when c.live then 'her' else 'no' end || ' portfolio'
)
from cases c;

select is(
  tests.try_as('lena', c.session,
    $$with u as (update public.profiles set display_name = 'Renamed'
                 where user_id = 'a0000000-0000-4000-8000-000000000061' returning 1) select count(*) from u$$),
  case when c.live then '1' else '0' end,
  'lena with ' || c.label || ': a profile update changes ' || case when c.live then '1 row' else 'no rows' end
)
from cases c;

select is(
  tests.try_as('lena', c.session,
    $$with d as (delete from public.alert_checks
                 where user_id = 'a0000000-0000-4000-8000-000000000061' returning 1) select count(*) from d$$),
  case when c.live then '1' else '0' end,
  'lena with ' || c.label || ': an alert-setting delete removes ' || case when c.live then '1 row' else 'no rows' end
)
from cases c;

select is(
  tests.try_as('lena', c.session,
    $$with i as (insert into public.alert_checks (portfolio_id, schedule)
                 values ('c0000000-0000-4000-8000-000000000061', 'weekly')
                 on conflict (user_id, portfolio_id) do update set schedule = excluded.schedule
                 returning 1) select count(*) from i$$),
  case when c.live then '1'
       else 'error 42501 new row violates row-level security policy for table "alert_checks"' end,
  'lena with ' || c.label || ': saving an alert setting '
    || case when c.live then 'works' else 'fails row-level security (42501)' end
)
from cases c;

-- otto's own live session still works: the check is per session, not per user.
select is(
  tests.try_as('otto', 'f0000000-0000-4000-8000-000000000062', 'select public.require_session()::text'),
  'a0000000-0000-4000-8000-000000000062',
  'otto with his live session: require_session returns his ID'
);

-- ---------------------------------------------------------------------------
-- No user JWT: service_role, and the database owner with no claims at all
-- ---------------------------------------------------------------------------
select is(
  tests.try_service($$select count(*) from public.profiles where user_id = 'a0000000-0000-4000-8000-000000000061'$$),
  '1', 'service_role still reads every table (it bypasses RLS and needs no session)'
);
select is(
  tests.try_service($$select public.delete_brokerage_login('a0000000-0000-4000-8000-000000000061', 'login-none')::text$$),
  'false', 'service_role still calls the brokerage writes'
);
select matches(
  tests.try_service('select public.require_session()::text'),
  '^error 42501 ', 'service_role still cannot call require_session'
);

select is(private.session_live(), false, 'no JWT at all: session_live is false');
select throws_ok(
  'select private.require_uid()', '42501', 'not_authenticated',
  'no JWT at all: require_uid raises not_authenticated, as before'
);

select is(
  (select count(*)::integer from public.alert_checks where user_id = 'a0000000-0000-4000-8000-000000000061'),
  1, 'lena''s alert setting is untouched'
);

select * from finish();
rollback;
