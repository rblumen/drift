-- Problem reports (20261226130000_submit_support_report.sql; spec §5.9).
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

insert into auth.users (id, email) values
  ('a0000000-0000-4000-8000-000000000091', 'rita9@example.test');
insert into auth.sessions (id, user_id) values
  ('a0000000-0000-4000-8000-000000000091', 'a0000000-0000-4000-8000-000000000091');

create function pg_temp.as_rita() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object(
    'sub', 'a0000000-0000-4000-8000-000000000091', 'role', 'authenticated',
    'session_id', 'a0000000-0000-4000-8000-000000000091', 'aal', 'aal1')::text, true);
  perform set_config('request.jwt.claim.sub', 'a0000000-0000-4000-8000-000000000091', true);
end;
$$;

-- No session: refused.
set local role anon;
select throws_ok(
  $$ select public.submit_support_report('problem', 'x', '{}', null) $$,
  '42501', null, 'anon cannot submit a report');
reset role;

select pg_temp.as_rita();
set local role authenticated;

select ok(
  public.submit_support_report('problem', '  Sync shows an error  ', '{"tab": "results"}', null) > 0,
  'a signed-in user can submit a report');
select throws_ok(
  $$ select public.submit_support_report('other', 'x', '{}', null) $$,
  '22023', 'invalid_kind', 'kind is problem or feedback');
select throws_ok(
  $$ select public.submit_support_report('problem', repeat('x', 4001), '{}', null) $$,
  '22023', 'description_too_long', 'the description is capped');
select throws_ok(
  $$ select public.submit_support_report('problem', 'x', '[]', null) $$,
  '22023', 'invalid_diagnostics', 'diagnostics is an object');
select throws_ok(
  $$ select public.submit_support_report('problem', 'x', '{}', 'not ciphertext') $$,
  '23514', null, 'a snapshot must be keyring ciphertext');
select throws_ok(
  $$ select * from public.support_reports $$,
  '42501', null, 'users still cannot read support_reports');
reset role;

select is(
  (select row(user_id, kind, description, status)::text from public.support_reports
   where user_id = 'a0000000-0000-4000-8000-000000000091'),
  row('a0000000-0000-4000-8000-000000000091'::uuid, 'problem', 'Sync shows an error', 'open')::text,
  'the report is stored for the caller, trimmed, open');

select * from finish();
rollback;
