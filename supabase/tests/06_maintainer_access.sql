-- Logged maintainer access (migration 20261207121200_maintainer_access.sql;
-- spec-account-linking D22). Exact privilege sets are asserted in 01.
--
-- The test session's own login (session_user) is registered as a maintainer
-- inside this transaction, so every log row must carry it as accessed_by.
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Fixture (synthetic): alex has a household, a portfolio, a login with one
-- account and two holdings, a sync run and a problem report.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('a0000000-0000-4000-8000-000000000061', 'alex6@example.test');

insert into public.portfolios (id, household_id, name, state, schema_version)
select 'c0000000-0000-4000-8000-000000000061', m.household_id, 'Synthetic', '{"version": 1}', 1
from public.household_members m where m.user_id = 'a0000000-0000-4000-8000-000000000061';

insert into public.brokerage_logins (id, user_id, institution, status) values
  ('login-alex6', 'a0000000-0000-4000-8000-000000000061', 'Brokerage A', 'ok');
insert into public.linked_accounts (id, login_id, user_id, institution, name, mask) values
  ('acct-alex6', 'login-alex6', 'a0000000-0000-4000-8000-000000000061', 'Brokerage A', 'Roth IRA', '0000');
insert into public.holdings (linked_account_id, security_id, ticker, kind, units, market_value, as_of) values
  ('acct-alex6', 'SEC-6', 'TEST6', 'etf', 10, 1000, now()),
  ('acct-alex6', 'CASH:USD', null, null, null, 50, now());
insert into public.sync_runs (user_id, trigger, lease_expires_at, status) values
  ('a0000000-0000-4000-8000-000000000061', 'manual', now() + interval '2 minutes', 'ok');
insert into public.support_reports (user_id, description) values
  ('a0000000-0000-4000-8000-000000000061', 'synthetic report');

-- Log rows written by this file, identified by reason.
create temp view my_log as
  select * from public.support_access_log where reason like 'pgtap 06:%';

-- ---------------------------------------------------------------------------
-- An unregistered login is refused, and nothing is logged
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select support.user_overview('a0000000-0000-4000-8000-000000000061', 'pgtap 06: unregistered') $$,
  '42501', 'not_a_registered_maintainer',
  'a login not in support.maintainers cannot read'
);
select is((select count(*)::integer from my_log), 0, 'a refused call writes no log row');

insert into support.maintainers (login) values (session_user);

-- ---------------------------------------------------------------------------
-- Each read function writes exactly one log row and returns its data
-- ---------------------------------------------------------------------------
select is(
  support.user_overview('a0000000-0000-4000-8000-000000000061', 'pgtap 06: overview')
    -> 'counts' ->> 'holdings',
  '2',
  'user_overview returns counts'
);
select ok(
  not (support.user_overview('a0000000-0000-4000-8000-000000000061', 'pgtap 06: overview 2')::text like '%TEST6%'),
  'user_overview returns no tickers'
);
select results_eq(
  $$ select accessed_by, subject_user_id, subject_portfolio_id, report_id, scope
     from my_log where reason = 'pgtap 06: overview' $$,
  $$ values (session_user::text collate "default", 'a0000000-0000-4000-8000-000000000061'::uuid, null::uuid, null::bigint,
             'user_overview') $$,
  'user_overview logs one row: who (session_user), whose, what'
);

select is(
  support.portfolio_state('c0000000-0000-4000-8000-000000000061', 'pgtap 06: portfolio') -> 'state',
  '{"version": 1}'::jsonb,
  'portfolio_state returns the stored state'
);
select results_eq(
  $$ select accessed_by, subject_user_id, subject_portfolio_id, report_id, scope
     from my_log where reason = 'pgtap 06: portfolio' $$,
  $$ values (session_user::text collate "default", null::uuid, 'c0000000-0000-4000-8000-000000000061'::uuid, null::bigint,
             'portfolio_state') $$,
  'portfolio_state logs one row with the subject portfolio'
);

select ok(
  not (support.linked_holdings('a0000000-0000-4000-8000-000000000061', 'pgtap 06: holdings', false)::text
       like '%TEST6%'),
  'linked_holdings without securities returns no tickers'
);
select is(
  jsonb_array_length(support.linked_holdings('a0000000-0000-4000-8000-000000000061', 'pgtap 06: holdings 2', false)
    -> 'accounts' -> 0 -> 'holdings'),
  2,
  'linked_holdings returns the account''s holdings'
);
select results_eq(
  $$ select accessed_by, subject_user_id, scope from my_log where reason = 'pgtap 06: holdings' $$,
  $$ values (session_user::text collate "default", 'a0000000-0000-4000-8000-000000000061'::uuid, 'linked_holdings') $$,
  'linked_holdings logs one row, scope linked_holdings'
);
select ok(
  support.linked_holdings('a0000000-0000-4000-8000-000000000061', 'pgtap 06: tickers', true)::text like '%TEST6%',
  'linked_holdings with securities returns tickers'
);
select results_eq(
  $$ select accessed_by, subject_user_id, scope from my_log where reason = 'pgtap 06: tickers' $$,
  $$ values (session_user::text collate "default", 'a0000000-0000-4000-8000-000000000061'::uuid, 'linked_holdings_with_securities') $$,
  'reading securities is logged with its own scope'
);

select is(
  jsonb_array_length(support.sync_activity('a0000000-0000-4000-8000-000000000061', 'pgtap 06: activity', 20)
    -> 'sync_runs'),
  1,
  'sync_activity returns the sync runs'
);
select results_eq(
  $$ select accessed_by, subject_user_id, scope from my_log where reason = 'pgtap 06: activity' $$,
  $$ values (session_user::text collate "default", 'a0000000-0000-4000-8000-000000000061'::uuid, 'sync_activity') $$,
  'sync_activity logs one row'
);

select is(
  support.problem_report(
    (select id from public.support_reports where user_id = 'a0000000-0000-4000-8000-000000000061'),
    'pgtap 06: report') ->> 'description',
  'synthetic report',
  'problem_report returns the report'
);
select results_eq(
  $$ select accessed_by, subject_user_id, report_id, scope from my_log where reason = 'pgtap 06: report' $$,
  $$ select session_user::text collate "default", r.user_id, r.id, 'problem_report'::text
     from public.support_reports r where r.user_id = 'a0000000-0000-4000-8000-000000000061' $$,
  'problem_report logs one row with the report and its user'
);

-- ---------------------------------------------------------------------------
-- A reason is required: refused calls return nothing and log nothing
-- ---------------------------------------------------------------------------
create temp table log_count as select count(*) as n from public.support_access_log;

select throws_ok(
  format($$ select support.%s $$, c.call),
  '22023', 'reason_required',
  format('%s refuses reason %s', split_part(c.call, '(', 1), c.label)
)
from (values
  ($$user_overview('a0000000-0000-4000-8000-000000000061', '')$$, 'empty'),
  ($$user_overview('a0000000-0000-4000-8000-000000000061', null)$$, 'null'),
  ($$user_overview('a0000000-0000-4000-8000-000000000061', '          ')$$, 'blank'),
  ($$user_overview('a0000000-0000-4000-8000-000000000061', 'debug')$$, 'too short'),
  ($$portfolio_state('c0000000-0000-4000-8000-000000000061', '')$$, 'empty'),
  ($$linked_holdings('a0000000-0000-4000-8000-000000000061', '', true)$$, 'empty'),
  ($$sync_activity('a0000000-0000-4000-8000-000000000061', '', 20)$$, 'empty'),
  ($$problem_report(1, '')$$, 'empty')
) as c(call, label);

select is(
  (select count(*) from public.support_access_log),
  (select n from log_count),
  'refused calls wrote no log rows'
);

-- ---------------------------------------------------------------------------
-- API roles cannot execute
-- ---------------------------------------------------------------------------
set local role anon;
select throws_ok(
  $$ select support.user_overview('a0000000-0000-4000-8000-000000000061', 'pgtap 06: as anon') $$,
  '42501', null, 'anon cannot call support functions'
);
reset role;

set local role authenticated;
select throws_ok(
  $$ select support.linked_holdings('a0000000-0000-4000-8000-000000000061', 'pgtap 06: as authenticated', true) $$,
  '42501', null, 'authenticated cannot call support functions'
);
reset role;

set local role service_role;
select throws_ok(
  $$ select support.portfolio_state('c0000000-0000-4000-8000-000000000061', 'pgtap 06: as service_role') $$,
  '42501', null, 'service_role cannot call support functions'
);
select throws_ok(
  $$ insert into public.support_access_log (accessed_by, scope, reason) values ('forged', 'x', 'pgtap 06: forged') $$,
  '42501', null, 'service_role cannot write log rows directly'
);
reset role;

-- ---------------------------------------------------------------------------
-- The log is append-only, even for the table owner
-- ---------------------------------------------------------------------------
select is(
  (select pg_get_userbyid(c.relowner)::text from pg_class c where c.oid = 'public.support_access_log'::regclass),
  current_user::text,
  'these checks run as the log table''s owner'
);
select throws_ok(
  $$ update public.support_access_log set reason = 'pgtap 06: rewritten' $$,
  '55000', 'support_access_log_is_append_only', 'the owner cannot update log rows'
);
select throws_ok(
  $$ delete from public.support_access_log where reason = 'pgtap 06: overview' $$,
  '55000', 'support_access_log_is_append_only', 'the owner cannot delete log rows'
);
select throws_ok(
  $$ delete from public.support_access_log where false $$,
  '55000', 'support_access_log_is_append_only', 'a delete matching no rows is refused too'
);
select throws_ok(
  $$ truncate public.support_access_log $$,
  '55000', 'support_access_log_is_append_only', 'the owner cannot truncate the log'
);
select is((select count(*)::integer from my_log where reason = 'pgtap 06: overview'), 1,
  'the log row survived');

select * from finish();
rollback;
