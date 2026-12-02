-- Server-only writes of synced brokerage data (migration
-- 20261201120000_snaptrade_writes.sql; #286, spec-account-linking §4.2, §6, D7).
-- Privileges are asserted as exact sets in 01; replace_holdings is in 02.
--
-- alex and sam each have a login; w() runs a statement as service_role, u() as
-- a signed-in user. Both return 'ok' or the SQLSTATE.
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

create schema tests;

-- Run as a role, with effects kept; an error rolls back only this call.
create function tests.run(p_role text, p_sub text, p_sql text) returns text language plpgsql as $$
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', p_sub, 'role', p_role)::text, true);
    perform set_config('request.jwt.claim.sub', coalesce(p_sub, ''), true);
    execute format('set local role %I', p_role);
    execute p_sql;
    reset role;
    return 'ok';
  exception when others then
    return sqlstate;
  end;
end;
$$;
create function tests.w(p_sql text) returns text language sql as
  $$ select tests.run('service_role', null, p_sql) $$;
create function tests.u(p_sql text) returns text language sql as
  $$ select tests.run('authenticated', 'a5000000-0000-4000-8000-000000000001', p_sql) $$;

insert into auth.users (id, email) values
  ('a5000000-0000-4000-8000-000000000001', 'alex5@example.test'),
  ('a5000000-0000-4000-8000-000000000002', 'sam5@example.test');
insert into public.brokerage_logins (id, user_id, institution, status) values
  ('login-sam', 'a5000000-0000-4000-8000-000000000002', 'Brokerage B', 'ok');
insert into public.linked_accounts (id, login_id, user_id, institution, name, mask) values
  ('acct-sam', 'login-sam', 'a5000000-0000-4000-8000-000000000002', 'Brokerage B', 'IRA', '1111');

-- ---------------------------------------------------------------------------
-- Signed-in users cannot write, whoever they are
-- ---------------------------------------------------------------------------
select is(tests.u(x.sql), '42501', 'a signed-in user cannot call ' || x.label)
from (values
  ('upsert_brokerage_data', $$select public.upsert_brokerage_data('a5000000-0000-4000-8000-000000000001', '[{"id": "made-up", "institution": "X", "status": "ok"}]', '[]')$$),
  ('delete_brokerage_login', $$select public.delete_brokerage_login('a5000000-0000-4000-8000-000000000001', 'login-x')$$),
  ('lock_brokerage', $$select private.lock_brokerage('a5000000-0000-4000-8000-000000000001')$$)
) as x(label, sql);
select is(tests.u($$select public.require_session()$$), 'ok', 'a signed-in user without MFA passes require_session');
select is(tests.run('anon', null, $$select public.require_session()$$), '42501', 'anon cannot call require_session');

-- ---------------------------------------------------------------------------
-- upsert_brokerage_data: insert, then update
-- ---------------------------------------------------------------------------
select is(tests.w($$select public.upsert_brokerage_data('a5000000-0000-4000-8000-000000000001',
  '[{"id": "login-alex", "institution": "Brokerage A", "status": "ok"}]',
  '[{"id": "acct-alex-1", "login_id": "login-alex", "institution": "Brokerage A", "name": "Taxable", "mask": "1234",
     "last_synced_at": "2026-12-01T10:00:00Z"},
    {"id": "acct-alex-2", "login_id": "login-alex", "institution": "Brokerage A", "name": "Roth IRA", "mask": "5678"}]')$$),
  'ok', 'the server inserts a login and its accounts');
select is((select user_id from public.brokerage_logins where id = 'login-alex'),
  'a5000000-0000-4000-8000-000000000001'::uuid, 'the login belongs to the user passed in');
select is((select count(*)::integer from public.linked_accounts
  where login_id = 'login-alex' and user_id = 'a5000000-0000-4000-8000-000000000001' and last_synced_at is null),
  2, 'accounts are stored, and last_synced_at waits for the holdings');

select is(tests.w($$select public.upsert_brokerage_data('a5000000-0000-4000-8000-000000000001',
  '[{"id": "login-alex", "institution": "Brokerage A", "status": "needs_reauth"}]',
  '[{"id": "acct-alex-1", "login_id": "login-alex", "institution": "Brokerage A", "name": "Renamed"}]')$$),
  'ok', 'a second call updates');
select is((select status from public.brokerage_logins where id = 'login-alex'), 'needs_reauth', 'status is updated');
select is((select name from public.linked_accounts where id = 'acct-alex-1'), 'Renamed', 'account name is updated');
select is((select count(*)::integer from public.linked_accounts where id = 'acct-alex-2'), 1,
  'accounts missing from the payload are left alone');
select is(public.upsert_brokerage_data('a5000000-0000-4000-8000-000000000001', '[]',
  '[{"id": "acct-alex-3", "login_id": "login-alex", "institution": "Brokerage A"}]'),
  '{"logins": 0, "account_ids": ["acct-alex-3"]}'::jsonb, 'returns what it wrote; a stored login is enough');

-- ---------------------------------------------------------------------------
-- upsert_brokerage_data: other users' rows, bad input
-- ---------------------------------------------------------------------------
select is(
  tests.w(format('select public.upsert_brokerage_data(%L, %L, %L)', 'a5000000-0000-4000-8000-000000000001', x.logins, x.accounts)),
  x.expected, x.label)
from (values
  ('[{"id": "login-sam", "institution": "X", "status": "error"}]', '[]', '42501', 'another user''s login cannot be overwritten'),
  ('[]', '[{"id": "acct-sam", "login_id": "login-alex", "institution": "X"}]', '42501', 'another user''s account cannot be taken over'),
  ('[]', '[{"id": "acct-new", "login_id": "login-sam", "institution": "X"}]', '42501', 'an account cannot go under another user''s login'),
  ('[]', '[{"id": "acct-new", "login_id": "nowhere", "institution": "X"}]', '42501', 'an account needs a login'),
  ('[{"id": "l", "institution": "X", "status": "broken"}]', '[]', '22023', 'unknown status'),
  ('[{"id": "l", "status": "ok"}]', '[]', '22023', 'login without institution'),
  ('[{"id": "l", "institution": "X", "status": "ok"}, {"id": "l", "institution": "X", "status": "ok"}]', '[]', '22023', 'repeated login id'),
  ('[]', '[{"id": "a", "login_id": "login-alex"}]', '22023', 'account without institution'),
  ('[]', '[{"id": "a", "login_id": "login-alex", "institution": "X", "mask": "123456789"}]', '22023', 'a mask longer than 4 (never a full number)'),
  ('{}', '[]', '22023', 'logins must be an array'),
  ('[]', '[1]', '22023', 'accounts must be objects'),
  (null, '[]', '22023', 'null logins')
) as x(logins, accounts, expected, label);
select is(tests.w(format($q$select public.upsert_brokerage_data('a5000000-0000-4000-8000-000000000001', %L, '[]')$q$,
  (select jsonb_agg(jsonb_build_object('id', 'l' || n, 'institution', 'X', 'status', 'ok')) from generate_series(1, 201) n))),
  '22023', 'too many logins');
select is(tests.w(format($q$select public.upsert_brokerage_data('a5000000-0000-4000-8000-000000000001', %L, '[]')$q$,
  jsonb_build_array(jsonb_build_object('id', repeat('x', 129), 'institution', 'X', 'status', 'ok')))),
  '22023', 'an id that is too long');
select is(tests.w($$select public.upsert_brokerage_data(null, '[]', '[]')$$), '42501', 'a user is required');
select results_eq(
  $$ select bl.institution, bl.status, la.user_id, la.login_id, la.name from public.brokerage_logins bl
     join public.linked_accounts la on la.login_id = bl.id where la.id = 'acct-sam' $$,
  $$ values ('Brokerage B', 'ok', 'a5000000-0000-4000-8000-000000000002'::uuid, 'login-sam', 'IRA') $$,
  'the other user''s rows are unchanged');

-- ---------------------------------------------------------------------------
-- delete_brokerage_login: cascade, ownership, and no coming back
-- ---------------------------------------------------------------------------
insert into public.households (id, name) values ('b5000000-0000-4000-8000-000000000001', 'H');
insert into public.portfolios (id, household_id, name, state, schema_version) values
  ('c5000000-0000-4000-8000-000000000001', 'b5000000-0000-4000-8000-000000000001', 'P', '{"version": 1}', 1);
insert into public.account_assignments (linked_account_id, household_id, portfolio_id) values
  ('acct-alex-1', 'b5000000-0000-4000-8000-000000000001', 'c5000000-0000-4000-8000-000000000001'),
  ('acct-sam', 'b5000000-0000-4000-8000-000000000001', 'c5000000-0000-4000-8000-000000000001');
insert into public.account_duplicates (household_id, linked_account_id, other_linked_account_id, status) values
  ('b5000000-0000-4000-8000-000000000001', 'acct-alex-1', 'acct-sam', 'suggested');
insert into public.holdings (linked_account_id, security_id, ticker, kind, units, market_value, as_of)
values ('acct-alex-1', 'SEC-1', 'TEST1', 'etf', 10, 1000, now());

select is(tests.w($$select public.delete_brokerage_login('a5000000-0000-4000-8000-000000000001', 'login-sam')$$), 'ok',
  'deleting another user''s login is not an error');
select is((select count(*)::integer from public.brokerage_logins where id = 'login-sam'), 1, '... and deletes nothing');

select is(public.delete_brokerage_login('a5000000-0000-4000-8000-000000000001', 'login-alex'), true, 'own login is deleted');
select is((select count(*)::integer from public.brokerage_logins where id = 'login-alex'), 0, 'the login is gone');
select is((select count(*)::integer from public.linked_accounts where login_id = 'login-alex'), 0, 'its accounts are gone');
select is((select count(*)::integer from public.holdings where linked_account_id = 'acct-alex-1'), 0, 'their holdings are gone');
select is((select count(*)::integer from public.account_assignments where linked_account_id = 'acct-alex-1'), 0, 'their assignments are gone');
select is((select count(*)::integer from public.account_duplicates where linked_account_id = 'acct-alex-1'), 0, 'their duplicate suggestions are gone');
select is((select count(*)::integer from public.account_assignments where linked_account_id = 'acct-sam'), 1, 'the other account stays assigned');
select is(public.delete_brokerage_login('a5000000-0000-4000-8000-000000000001', 'login-alex'), false, 'deleting again is fine');

select is(public.upsert_brokerage_data('a5000000-0000-4000-8000-000000000001',
  '[{"id": "login-alex", "institution": "Brokerage A", "status": "ok"}, {"id": "login-new", "institution": "Brokerage C", "status": "ok"}]',
  '[{"id": "acct-alex-1", "login_id": "login-alex", "institution": "Brokerage A"}, {"id": "acct-new", "login_id": "login-new", "institution": "Brokerage C"}]'),
  '{"logins": 1, "account_ids": ["acct-new"]}'::jsonb,
  'a sync that still sees a removed connection skips it and stores the rest');
select is((select count(*)::integer from public.brokerage_logins where id = 'login-alex'), 0, 'the removed login stays gone');
select is(public.upsert_brokerage_data('a5000000-0000-4000-8000-000000000001', '[]',
  '[{"id": "acct-alex-1", "login_id": "login-alex", "institution": "Brokerage A"}]'),
  '{"logins": 0, "account_ids": []}'::jsonb, 'nor do its accounts come back on their own');
select is(tests.w($$select public.upsert_brokerage_data('a5000000-0000-4000-8000-000000000002',
  '[{"id": "login-sam", "institution": "Brokerage B", "status": "ok"}]', '[]')$$), 'ok',
  'one user''s removal record does not affect another user''s login');

select * from finish();
rollback;
