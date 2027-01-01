-- Schema shape, RLS coverage, and the exact privilege set of every Data API
-- role (spec §4, §8). Production has auto-granting off; these tests fail if
-- any table or function is reachable without an explicit grant, so they can't
-- pass only because a local stack auto-grants.
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
select tables_are(
  'public',
  array[
    'households', 'household_members', 'profiles', 'household_invites',
    'household_people', 'household_events', 'portfolios', 'brokerage_logins',
    'linked_accounts', 'account_assignments', 'account_duplicates', 'holdings',
    'sync_runs', 'portfolio_snapshots', 'alert_checks', 'snaptrade_users',
    'waitlist', 'support_reports', 'support_access_log', 'referral_codes',
    'rate_limits', 'removed_logins', 'deletion_requests'
  ],
  'public has exactly the spec §4 tables'
);

select is_empty(
  $$ select c.relname::text
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity $$,
  'RLS is enabled on every public table'
);

select is_empty(
  $$ select c.relname::text
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('v', 'm', 'f') $$,
  'no views, materialized views or foreign tables in public (they would bypass RLS)'
);

select is_empty(
  $$ select tablename::text from pg_policies
     where schemaname = 'public'
       and tablename in ('household_invites', 'snaptrade_users', 'waitlist',
                         'support_reports', 'support_access_log', 'rate_limits', 'removed_logins',
                         'deletion_requests') $$,
  'server-only tables have no policies'
);

select set_eq(
  $$ select tablename::text, cmd::text from pg_policies where schemaname = 'public' $$,
  $$ values
       ('households', 'SELECT'), ('household_members', 'SELECT'), ('profiles', 'SELECT'),
       ('profiles', 'UPDATE'), ('household_people', 'SELECT'), ('household_events', 'SELECT'),
       ('portfolios', 'SELECT'), ('brokerage_logins', 'SELECT'), ('linked_accounts', 'SELECT'),
       ('account_assignments', 'SELECT'), ('account_duplicates', 'SELECT'), ('holdings', 'SELECT'),
       ('sync_runs', 'SELECT'), ('portfolio_snapshots', 'SELECT'), ('alert_checks', 'SELECT'),
       ('alert_checks', 'INSERT'), ('alert_checks', 'UPDATE'), ('alert_checks', 'DELETE'),
       ('referral_codes', 'SELECT'),
       -- Restrictive MFA and live-session policies (20261130120000_require_aal2.sql,
       -- 20261207121000_require_live_session.sql): two per table, one row here
       -- (set_eq ignores duplicates; 04 and 06 check each one's body).
       ('households', 'ALL'), ('household_members', 'ALL'), ('profiles', 'ALL'),
       ('household_people', 'ALL'), ('household_events', 'ALL'), ('portfolios', 'ALL'),
       ('brokerage_logins', 'ALL'), ('linked_accounts', 'ALL'), ('account_assignments', 'ALL'),
       ('account_duplicates', 'ALL'), ('holdings', 'ALL'), ('sync_runs', 'ALL'),
       ('portfolio_snapshots', 'ALL'), ('alert_checks', 'ALL'), ('referral_codes', 'ALL') $$,
  'policies are exactly the expected set'
);

select is_empty(
  $$ select tablename::text from pg_policies
     where schemaname = 'public' and not (roles @> array['authenticated'::name] and cardinality(roles) = 1) $$,
  'every policy applies to authenticated only'
);

select hasnt_column('public', 'holdings', 'price', 'holdings stores market_value, never price (§11 Q6)');
select col_not_null('public', 'holdings', 'market_value', 'holdings.market_value is required');
select col_is_pk('public', 'account_assignments', array['linked_account_id', 'household_id'],
  'account_assignments PK is (linked_account_id, household_id): one portfolio per household');

select has_function('private', 'household_role', array['uuid'], 'private.household_role(uuid) exists');
select is(
  (select p.prosecdef from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'private' and p.proname = 'household_role'),
  true,
  'private.household_role is security definer'
);
select is(has_schema_privilege('anon', 'private', 'USAGE'), false,
  'anon has no access to the private schema');

-- Every security-definer function pins search_path = ''.
select is_empty(
  $$ select n.nspname || '.' || p.proname
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('public', 'private', 'support') and p.prosecdef
       and not coalesce(p.proconfig @> array['search_path=""'], false) $$,
  'every security-definer function sets search_path = '''''
);

-- ---------------------------------------------------------------------------
-- Table privileges: exact sets per role
-- ---------------------------------------------------------------------------
create temp view table_privs as
  select r.rolname::text as role, c.relname::text as tbl, pr.priv
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  cross join (values ('anon'), ('authenticated'), ('service_role')) as r(rolname)
  cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'),
                     ('REFERENCES'), ('TRIGGER')) as pr(priv)
  where n.nspname = 'public' and c.relkind in ('r', 'p')
    and case
          when pr.priv in ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
            then has_any_column_privilege(r.rolname, c.oid, pr.priv)
          else has_table_privilege(r.rolname, c.oid, pr.priv)
        end;

select is_empty(
  $$ select tbl, priv from table_privs where role = 'anon' $$,
  'anon has no privilege on any table'
);

select set_eq(
  $$ select tbl, priv from table_privs where role = 'authenticated' $$,
  $$ values
       ('households', 'SELECT'), ('household_members', 'SELECT'), ('profiles', 'SELECT'),
       ('profiles', 'UPDATE'), ('household_people', 'SELECT'), ('household_events', 'SELECT'),
       ('portfolios', 'SELECT'), ('brokerage_logins', 'SELECT'), ('linked_accounts', 'SELECT'),
       ('account_assignments', 'SELECT'), ('account_duplicates', 'SELECT'), ('holdings', 'SELECT'),
       ('sync_runs', 'SELECT'), ('portfolio_snapshots', 'SELECT'), ('alert_checks', 'SELECT'),
       ('alert_checks', 'INSERT'), ('alert_checks', 'UPDATE'), ('alert_checks', 'DELETE'),
       ('referral_codes', 'SELECT') $$,
  'authenticated has exactly the expected table privileges'
);

select set_eq(
  $$ select column_name::text from information_schema.column_privileges
     where table_schema = 'public' and table_name = 'profiles'
       and grantee = 'authenticated' and privilege_type = 'UPDATE' $$,
  array['display_name', 'announcements_opt_in', 'terms_version'],
  'authenticated may update only display_name, announcements_opt_in, terms_version on profiles'
);

select set_eq(
  $$ select column_name::text from information_schema.column_privileges
     where table_schema = 'public' and table_name = 'alert_checks'
       and grantee = 'authenticated' and privilege_type = 'UPDATE' $$,
  array['schedule', 'day', 'rule', 'window_days', 'min_days', 'class_overrides', 'enabled'],
  'authenticated may update only alert settings, never episodes or last_*'
);

select set_eq(
  $$ select tbl, priv from table_privs where role = 'service_role' $$,
  $$ select c.relname::text, p.priv
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) as p(priv)
     where n.nspname = 'public' and c.relkind = 'r'
       and not (c.relname in ('household_events', 'support_access_log') and p.priv in ('UPDATE', 'DELETE'))
       and not (c.relname = 'support_access_log' and p.priv = 'INSERT') $$,
  'service_role has select/insert/update/delete everywhere except updates and deletes on append-only logs, and inserts into support_access_log'
);

-- ---------------------------------------------------------------------------
-- Function privileges: exact sets per role
-- ---------------------------------------------------------------------------
create temp view function_privs as
  select r.rolname::text as role, n.nspname || '.' || p.proname as fn
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  cross join (values ('anon'), ('authenticated'), ('service_role')) as r(rolname)
  where n.nspname in ('public', 'private')
    and has_function_privilege(r.rolname, p.oid, 'EXECUTE');

select set_eq(
  $$ select fn from function_privs where role = 'anon' $$,
  array['public.health_ping'],
  'anon can execute only health_ping'
);

select set_eq(
  $$ select fn from function_privs where role = 'authenticated' $$,
  array[
    'public.health_ping',
    'public.create_household', 'public.rename_household',
    'public.add_person', 'public.rename_person', 'public.remove_person',
    'public.create_portfolio', 'public.rename_portfolio', 'public.delete_portfolio',
    'public.save_portfolio',
    'public.assign_account', 'public.unassign_account', 'public.move_account',
    'public.map_account', 'public.set_account_owners',
    'public.begin_sync', 'public.require_session',
    'public.deletion_blockers', 'public.set_member_role', 'public.delete_household',
    'public.accept_invite', 'public.submit_support_report',
    'private.household_role', 'private.visible_linked_account_ids', 'private.visible_login_ids',
    'private.mfa_satisfied', 'private.session_live'
  ],
  'authenticated can execute exactly the user RPCs and the policy helpers'
);

select set_eq(
  $$ select fn from function_privs where role = 'service_role' $$,
  array['public.health_ping', 'public.check_rate_limit', 'public.prune_rate_limits',
        'public.upsert_brokerage_data', 'public.replace_holdings', 'public.delete_brokerage_login',
        'public.finish_sync', 'public.begin_cron_sync', 'public.prepare_profile_deletion'],
  'service_role can execute only health_ping, the rate-limit functions, the brokerage writes, finish_sync, begin_cron_sync and prepare_profile_deletion'
);

-- ---------------------------------------------------------------------------
-- Maintainer access (D22, 20261207121200_maintainer_access.sql)
-- ---------------------------------------------------------------------------
select tables_are('support', array['maintainers'], 'support has only the maintainers table');
select is_empty(
  $$ select c.relname::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'support' and c.relkind in ('r', 'p') and not c.relrowsecurity $$,
  'RLS is enabled on every support table'
);
select is(
  (select array_agg(r order by r) from unnest(array['anon', 'authenticated', 'service_role']) r
   where has_schema_privilege(r, 'support', 'USAGE')),
  null,
  'anon, authenticated and service_role have no usage on the support schema'
);
select is_empty(
  $$ select r.rolname || ' ' || c.relname || ' ' || pr.priv
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     cross join (values ('anon'), ('authenticated'), ('service_role'), ('drift_support')) as r(rolname)
     cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) as pr(priv)
     where n.nspname = 'support' and c.relkind = 'r'
       and has_table_privilege(r.rolname, c.oid, pr.priv) $$,
  'no API role and not drift_support has any privilege on support tables'
);
select is_empty(
  $$ select r.rolname || ' ' || p.proname
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     cross join (values ('anon'), ('authenticated'), ('service_role')) as r(rolname)
     where n.nspname = 'support' and has_function_privilege(r.rolname, p.oid, 'EXECUTE') $$,
  'anon, authenticated and service_role cannot execute any support function'
);
select set_eq(
  $$ select p.proname::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'support' and has_function_privilege('drift_support', p.oid, 'EXECUTE') $$,
  array['user_overview', 'portfolio_state', 'linked_holdings', 'sync_activity', 'problem_report',
        'problem_report_snapshot', 'snaptrade_inactive_users'],
  'drift_support can execute exactly the logged read functions'
);
select set_eq(
  $$ select p.proname::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'support' and p.prosecdef $$,
  array['user_overview', 'portfolio_state', 'linked_holdings', 'sync_activity', 'problem_report',
        'problem_report_snapshot', 'snaptrade_inactive_users'],
  'the read functions, and only they, are security definer'
);
select has_column('public', 'support_access_log', 'subject_portfolio_id',
  'support_access_log records a subject portfolio');
select is(
  (select t.tgenabled::text from pg_trigger t
   where t.tgrelid = 'public.support_access_log'::regclass and t.tgname = 'support_access_log_append_only'),
  'A',
  'the append-only trigger on support_access_log is enabled ALWAYS'
);

-- ---------------------------------------------------------------------------
-- The two RPCs api/v1/ depends on
-- ---------------------------------------------------------------------------
select function_returns('public', 'health_ping', array[]::text[], 'boolean', 'health_ping() returns boolean');
select function_returns('public', 'check_rate_limit', array['text', 'integer', 'integer'], 'boolean',
  'check_rate_limit(text, integer, integer) returns boolean');

set local role anon;
select is(public.health_ping(), true, 'anon can call health_ping');
select throws_ok(
  $$ select public.check_rate_limit('test:route', 60, 2) $$,
  '42501', null, 'anon cannot call check_rate_limit'
);
reset role;

set local role authenticated;
select throws_ok(
  $$ select public.check_rate_limit('test:route', 60, 2) $$,
  '42501', null, 'authenticated cannot call check_rate_limit'
);
reset role;

set local role service_role;
select is(public.check_rate_limit('test:route', 3600, 2), true, 'rate limit: first call allowed');
select is(public.check_rate_limit('test:route', 3600, 2), true, 'rate limit: second call allowed');
select is(public.check_rate_limit('test:route', 3600, 2), false, 'rate limit: third call over the limit');
select is(public.check_rate_limit('test:other-route', 3600, 2), true, 'rate limit: keys are independent');
select throws_ok(
  $$ select public.check_rate_limit('', 60, 2) $$,
  '22023', 'invalid_rate_limit', 'rate limit rejects an empty key'
);
select is(public.prune_rate_limits(interval '2 hours'), 0, 'prune keeps recent windows');
select is(public.prune_rate_limits(interval '-1 hour'), 2, 'prune deletes windows older than the cutoff');
reset role;

-- ---------------------------------------------------------------------------
-- Personal household on signup (spec §5.3, spec-households R1.1)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values ('a0000000-0000-4000-8000-0000000000ff', 'newuser@example.test');

select is(
  (select display_name from public.profiles where user_id = 'a0000000-0000-4000-8000-0000000000ff'),
  'newuser',
  'a new auth user gets a profile'
);
select is(
  (select count(*)::integer from public.household_members
   where user_id = 'a0000000-0000-4000-8000-0000000000ff' and role = 'owner'),
  1,
  'a new auth user owns exactly one (personal) household'
);
select is(
  (select h.name from public.households h
   join public.household_members m on m.household_id = h.id
   where m.user_id = 'a0000000-0000-4000-8000-0000000000ff'),
  'Personal',
  'the personal household is named Personal'
);
select is(
  (select count(*)::integer from public.household_people hp
   join public.household_members m on m.household_id = hp.household_id
   where m.user_id = 'a0000000-0000-4000-8000-0000000000ff'
     and hp.user_id = 'a0000000-0000-4000-8000-0000000000ff'),
  1,
  'the personal household has a person for the user'
);

select * from finish();
rollback;
