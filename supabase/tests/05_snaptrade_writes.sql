-- Server writes for SnapTrade connections, as the linker (migration
-- 20261201120000_snaptrade_writes.sql; #286, spec-account-linking §4.2, §6, D7).
--
-- Actors: alex (has a login), sam (has another login), anon.
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

-- ---------------------------------------------------------------------------
-- Helpers (exist only inside this transaction)
-- ---------------------------------------------------------------------------
create schema tests;

create function tests.act_as(p_id uuid) returns void language plpgsql as $$
begin
  if p_id is null then
    perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
    perform set_config('request.jwt.claim.sub', '', true);
    set local role anon;
  else
    perform set_config('request.jwt.claims', json_build_object('sub', p_id, 'role', 'authenticated')::text, true);
    perform set_config('request.jwt.claim.sub', p_id::text, true);
    set local role authenticated;
  end if;
end;
$$;

-- 'ok' or the SQLSTATE, always rolled back.
create function tests.can(p_id uuid, p_sql text) returns text language plpgsql as $$
begin
  begin
    perform tests.act_as(p_id);
    execute p_sql;
    raise exception 'rollback' using errcode = 'TSTOK';
  exception
    when sqlstate 'TSTOK' then
      return 'ok';
    when others then
      return sqlstate;
  end;
end;
$$;

-- Run as a user; effects persist.
create function tests.exec_as(p_id uuid, p_sql text) returns void language plpgsql as $$
begin
  perform tests.act_as(p_id);
  execute p_sql;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.jwt.claim.sub', '', true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Fixture (synthetic)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('a5000000-0000-4000-8000-000000000001', 'alex5@example.test'),
  ('a5000000-0000-4000-8000-000000000002', 'sam5@example.test');

insert into public.brokerage_logins (id, user_id, institution, status) values
  ('login-sam', 'a5000000-0000-4000-8000-000000000002', 'Brokerage B', 'ok');
insert into public.linked_accounts (id, login_id, user_id, institution, name, mask) values
  ('acct-sam', 'login-sam', 'a5000000-0000-4000-8000-000000000002', 'Brokerage B', 'IRA', '1111');

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
select ok(has_function_privilege('authenticated', 'public.upsert_brokerage_data(jsonb, jsonb)', 'EXECUTE'),
  'authenticated can execute upsert_brokerage_data');
select ok(has_function_privilege('authenticated', 'public.set_login_status(text, text)', 'EXECUTE'),
  'authenticated can execute set_login_status');
select ok(has_function_privilege('authenticated', 'public.delete_brokerage_login(text)', 'EXECUTE'),
  'authenticated can execute delete_brokerage_login');
select ok(not has_function_privilege('anon', 'public.upsert_brokerage_data(jsonb, jsonb)', 'EXECUTE'),
  'anon cannot execute upsert_brokerage_data');
select ok(not has_function_privilege('service_role', 'public.upsert_brokerage_data(jsonb, jsonb)', 'EXECUTE'),
  'service_role cannot execute upsert_brokerage_data (the server acts as the user, D18)');

-- ---------------------------------------------------------------------------
-- upsert_brokerage_data: insert, then update
-- ---------------------------------------------------------------------------
select lives_ok(
  $$ select tests.exec_as('a5000000-0000-4000-8000-000000000001', $q$
       select public.upsert_brokerage_data(
         '[{"id": "login-alex", "institution": "Brokerage A", "status": "ok"}]',
         '[{"id": "acct-alex-1", "login_id": "login-alex", "institution": "Brokerage A", "name": "Taxable",
            "account_type": "investmentAccount", "mask": "1234", "last_synced_at": "2026-12-01T10:00:00Z"},
           {"id": "acct-alex-2", "login_id": "login-alex", "institution": "Brokerage A", "name": "Roth IRA",
            "account_type": null, "mask": "5678", "last_synced_at": null}]')
     $q$) $$,
  'the caller inserts a new login and its accounts'
);

select is(
  (select user_id from public.brokerage_logins where id = 'login-alex'),
  'a5000000-0000-4000-8000-000000000001'::uuid,
  'the login belongs to the caller (from auth.uid(), not the payload)'
);
select is(
  (select count(*)::integer from public.linked_accounts where login_id = 'login-alex'
     and user_id = 'a5000000-0000-4000-8000-000000000001'),
  2, 'both accounts are stored under the caller'
);

select lives_ok(
  $$ select tests.exec_as('a5000000-0000-4000-8000-000000000001', $q$
       select public.upsert_brokerage_data(
         '[{"id": "login-alex", "institution": "Brokerage A", "status": "needs_reauth"}]',
         '[{"id": "acct-alex-1", "login_id": "login-alex", "institution": "Brokerage A", "name": "Taxable (renamed)",
            "account_type": "investmentAccount", "mask": "1234", "last_synced_at": null}]')
     $q$) $$,
  'a second upsert updates the caller''s rows'
);
select is((select status from public.brokerage_logins where id = 'login-alex'), 'needs_reauth',
  'login status is updated');
select is((select name from public.linked_accounts where id = 'acct-alex-1'), 'Taxable (renamed)',
  'account name is updated');
select is((select last_synced_at from public.linked_accounts where id = 'acct-alex-1'),
  '2026-12-01T10:00:00Z'::timestamptz,
  'a null last_synced_at keeps the last good timestamp');
select is((select count(*)::integer from public.linked_accounts where id = 'acct-alex-2'), 1,
  'accounts missing from the payload are left alone');

select lives_ok(
  $$ select tests.exec_as('a5000000-0000-4000-8000-000000000001', $q$
       select public.upsert_brokerage_data('[]',
         '[{"id": "acct-alex-3", "login_id": "login-alex", "institution": "Brokerage A", "last_synced_at": "2026-12-01T11:00:00Z"}]')
     $q$) $$,
  'an account can be added under a login the caller already has'
);

-- ---------------------------------------------------------------------------
-- upsert_brokerage_data: someone else's rows, bad input
-- ---------------------------------------------------------------------------
select is(tests.can(x.uid, x.sql), x.expected, x.label)
from (values
  ('a5000000-0000-4000-8000-000000000001'::uuid,
   $$select public.upsert_brokerage_data('[{"id": "login-sam", "institution": "X", "status": "ok"}]', '[]')$$,
   '42501', 'another user''s login cannot be overwritten'),
  ('a5000000-0000-4000-8000-000000000001'::uuid,
   $$select public.upsert_brokerage_data('[]', '[{"id": "acct-sam", "login_id": "login-alex", "institution": "X"}]')$$,
   '42501', 'another user''s account cannot be taken over'),
  ('a5000000-0000-4000-8000-000000000001'::uuid,
   $$select public.upsert_brokerage_data('[]', '[{"id": "acct-new", "login_id": "login-sam", "institution": "X"}]')$$,
   '42501', 'an account cannot be put under another user''s login'),
  ('a5000000-0000-4000-8000-000000000001'::uuid,
   $$select public.upsert_brokerage_data('[]', '[{"id": "acct-new", "login_id": "login-nowhere", "institution": "X"}]')$$,
   '42501', 'an account needs a login'),
  ('a5000000-0000-4000-8000-000000000001'::uuid,
   $$select public.upsert_brokerage_data('[{"id": "l", "institution": "X", "status": "broken"}]', '[]')$$,
   '22023', 'unknown login status rejected'),
  ('a5000000-0000-4000-8000-000000000001'::uuid,
   $$select public.upsert_brokerage_data('[{"id": "l", "status": "ok"}]', '[]')$$,
   '22023', 'login without institution rejected'),
  ('a5000000-0000-4000-8000-000000000001'::uuid,
   $$select public.upsert_brokerage_data('[{"id": "l", "institution": "X", "status": "ok"}, {"id": "l", "institution": "X", "status": "ok"}]', '[]')$$,
   '22023', 'repeated login id rejected'),
  ('a5000000-0000-4000-8000-000000000001'::uuid,
   $$select public.upsert_brokerage_data('[]', '[{"id": "a", "login_id": "login-alex"}]')$$,
   '22023', 'account without institution rejected'),
  ('a5000000-0000-4000-8000-000000000001'::uuid,
   $$select public.upsert_brokerage_data('{}', '[]')$$,
   '22023', 'logins must be an array'),
  ('a5000000-0000-4000-8000-000000000001'::uuid,
   $$select public.upsert_brokerage_data('[]', '[1]')$$,
   '22023', 'accounts must be objects'),
  (null::uuid,
   $$select public.upsert_brokerage_data('[]', '[]')$$,
   '42501', 'anon cannot call it')
) as x(uid, sql, expected, label);

select is((select institution from public.brokerage_logins where id = 'login-sam'), 'Brokerage B',
  'the other user''s login is unchanged');

-- ---------------------------------------------------------------------------
-- set_login_status
-- ---------------------------------------------------------------------------
select is(tests.can(x.uid, x.sql), x.expected, x.label)
from (values
  ('a5000000-0000-4000-8000-000000000001'::uuid, $$select public.set_login_status('login-alex', 'ok')$$, 'ok', 'set_login_status: own login'),
  ('a5000000-0000-4000-8000-000000000001'::uuid, $$select public.set_login_status('login-sam', 'error')$$, '42501', 'set_login_status: another user''s login'),
  ('a5000000-0000-4000-8000-000000000001'::uuid, $$select public.set_login_status('login-nowhere', 'ok')$$, '42501', 'set_login_status: no such login'),
  ('a5000000-0000-4000-8000-000000000001'::uuid, $$select public.set_login_status('login-alex', 'gone')$$, '22023', 'set_login_status: unknown status'),
  (null::uuid, $$select public.set_login_status('login-alex', 'ok')$$, '42501', 'set_login_status: anon')
) as x(uid, sql, expected, label);

-- ---------------------------------------------------------------------------
-- delete_brokerage_login
-- ---------------------------------------------------------------------------
insert into public.holdings (linked_account_id, security_id, ticker, kind, units, market_value, as_of)
values ('acct-alex-1', 'SEC-1', 'TEST1', 'etf', 10, 1000, now());

select is(tests.can('a5000000-0000-4000-8000-000000000001', $$select public.delete_brokerage_login('login-sam')$$), 'ok',
  'deleting another user''s login is not an error');
select is((select count(*)::integer from public.brokerage_logins where id = 'login-sam'), 1,
  '... and deletes nothing');

select lives_ok(
  $$ select tests.exec_as('a5000000-0000-4000-8000-000000000001', $q$select public.delete_brokerage_login('login-alex')$q$) $$,
  'the caller deletes their own login'
);
select is((select count(*)::integer from public.brokerage_logins where id = 'login-alex'), 0, 'the login is gone');
select is((select count(*)::integer from public.linked_accounts where login_id = 'login-alex'), 0, 'its accounts are gone');
select is((select count(*)::integer from public.holdings where linked_account_id = 'acct-alex-1'), 0, 'their holdings are gone');
select lives_ok(
  $$ select tests.exec_as('a5000000-0000-4000-8000-000000000001', $q$select public.delete_brokerage_login('login-alex')$q$) $$,
  'deleting again is fine (idempotent)'
);
select is(tests.can(null, $$select public.delete_brokerage_login('login-sam')$$), '42501', 'anon cannot delete');

select * from finish();
rollback;
