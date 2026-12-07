-- Realtime for portfolios (spec-account-linking §5.4; migration
-- 20261129120000_realtime.sql). Realtime's postgres_changes delivers a row
-- change only to subscribers whose role and JWT claims pass the table's RLS
-- SELECT policy, so these tests check the two halves that matter:
--   1. public.portfolios, and nothing else in public, is in supabase_realtime;
--   2. SELECT on portfolios, as Realtime evaluates it, is still limited to
--      members of the portfolio's household.
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Publication
-- ---------------------------------------------------------------------------
select ok(
  exists (select 1 from pg_catalog.pg_publication where pubname = 'supabase_realtime'),
  'the supabase_realtime publication exists'
);

select ok(
  not (select puballtables from pg_catalog.pg_publication where pubname = 'supabase_realtime'),
  'supabase_realtime is not FOR ALL TABLES'
);

select set_eq(
  $$ select tablename::text from pg_catalog.pg_publication_tables
     where pubname = 'supabase_realtime' and schemaname = 'public' $$,
  array['portfolios'],
  'portfolios is the only public table in supabase_realtime (no brokerage data streams)'
);

select ok(
  (select c.relrowsecurity from pg_catalog.pg_class c
   join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relname = 'portfolios'),
  'RLS is still enabled on portfolios'
);

select policies_are(
  'public', 'portfolios', array['portfolios_select_member', 'portfolios_require_mfa', 'portfolios_require_session'],
  'portfolios has only the member SELECT policy and the restrictive MFA and live-session policies'
);

-- ---------------------------------------------------------------------------
-- Helpers (exist only inside this transaction)
-- ---------------------------------------------------------------------------
create schema tests;

create table tests.actors (name text primary key, id uuid);
insert into tests.actors (name, id) values
  ('alex', 'a0000000-0000-4000-8000-000000000011'),
  ('sam',  'a0000000-0000-4000-8000-000000000012'),
  ('nora', 'a0000000-0000-4000-8000-000000000013');

-- Number of rows an actor sees, evaluated the way Realtime authorizes a
-- subscriber: role authenticated (or anon) with that user's JWT claims
-- (session_id included: Realtime keeps the token's claims).
create function tests.rows_as(p_actor text, p_sql text) returns integer language plpgsql as $$
declare
  v_id uuid;
  v_role text := 'authenticated';
  v integer;
begin
  if p_actor = 'anon' then
    v_role := 'anon';
  else
    select a.id into strict v_id from tests.actors a where a.name = p_actor;
  end if;
  perform set_config('request.jwt.claims', json_build_object('sub', v_id, 'role', v_role, 'session_id', v_id)::text, true);
  perform set_config('request.jwt.claim.sub', coalesce(v_id::text, ''), true);
  execute format('set local role %I', v_role);
  execute 'select count(*) from (' || p_sql || ') q' into v;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
  return v;
end;
$$;

-- Run a single-value query as a signed-in actor and return it as text.
create function tests.eval_as(p_actor text, p_sql text) returns text language plpgsql as $$
declare
  v_id uuid;
  v text;
begin
  select a.id into strict v_id from tests.actors a where a.name = p_actor;
  perform set_config('request.jwt.claims', json_build_object('sub', v_id, 'role', 'authenticated', 'session_id', v_id)::text, true);
  perform set_config('request.jwt.claim.sub', v_id::text, true);
  set local role authenticated;
  execute p_sql into v;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
  return v;
end;
$$;

-- ---------------------------------------------------------------------------
-- Fixture: a shared household (alex owner, sam editor) with one portfolio.
-- nora is a Drift user with only her own personal household.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email)
select a.id, a.name || '@example.test' from tests.actors a;
-- Each actor's session_id claim is their user ID; this is that session.
insert into auth.sessions (id, user_id)
select a.id, a.id from tests.actors a;

insert into public.households (id, name, created_by) values
  ('b0000000-0000-4000-8000-000000000011', 'Alex & Sam', 'a0000000-0000-4000-8000-000000000011');
insert into public.household_members (household_id, user_id, role, display_name) values
  ('b0000000-0000-4000-8000-000000000011', 'a0000000-0000-4000-8000-000000000011', 'owner', 'Alex'),
  ('b0000000-0000-4000-8000-000000000011', 'a0000000-0000-4000-8000-000000000012', 'editor', 'Sam');
insert into public.portfolios (id, household_id, name, state, schema_version) values
  ('c0000000-0000-4000-8000-000000000011', 'b0000000-0000-4000-8000-000000000011', 'Ours', '{"version": 1}', 1);

-- ---------------------------------------------------------------------------
-- Who would receive this row's changes
-- ---------------------------------------------------------------------------
select is(
  tests.rows_as('alex', $$select 1 from public.portfolios where id = 'c0000000-0000-4000-8000-000000000011'$$),
  1, 'the owner can read the published row'
);
select is(
  tests.rows_as('sam', $$select 1 from public.portfolios where id = 'c0000000-0000-4000-8000-000000000011'$$),
  1, 'an editor can read the published row'
);
select is(
  tests.rows_as('nora', $$select 1 from public.portfolios where id = 'c0000000-0000-4000-8000-000000000011'$$),
  0, 'a non-member cannot read it, so Realtime sends her nothing'
);
select is(
  tests.rows_as('nora', $$select 1 from public.portfolios$$),
  0, 'a user with no portfolio yet sees no portfolios at all'
);
select throws_ok(
  $$ select tests.rows_as('anon', 'select 1 from public.portfolios') $$,
  '42501', null,
  'anon has no access to portfolios'
);

-- A save keeps the row visible to members and invisible to others.
select is(
  tests.eval_as('sam', $$select public.save_portfolio('c0000000-0000-4000-8000-000000000011', 0, '{"version": 1, "n": 1}', '{}') ->> 'status'$$),
  'ok', 'an editor saves (revision 0 to 1)'
);
select is(
  tests.rows_as('alex', $$select 1 from public.portfolios where id = 'c0000000-0000-4000-8000-000000000011' and revision = 1$$),
  1, 'members read the saved revision'
);
select is(
  tests.rows_as('nora', $$select 1 from public.portfolios where id = 'c0000000-0000-4000-8000-000000000011' and revision = 1$$),
  0, 'the saved revision is still hidden from a non-member'
);

-- A former member stops receiving changes as soon as they leave.
delete from public.household_members
where household_id = 'b0000000-0000-4000-8000-000000000011' and user_id = 'a0000000-0000-4000-8000-000000000012';
select is(
  tests.rows_as('sam', $$select 1 from public.portfolios where id = 'c0000000-0000-4000-8000-000000000011'$$),
  0, 'a former member can no longer read the row'
);

select * from finish();
rollback;
