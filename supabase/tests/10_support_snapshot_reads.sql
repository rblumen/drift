-- Logged reads of a problem-report snapshot and of inactive SnapTrade users
-- (20261226140000_support_snapshot_and_snaptrade_reads.sql; D22, §8).
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

insert into auth.users (id, email) values
  ('a0000000-0000-4000-8000-000000000101', 'tess10@example.test'),
  ('a0000000-0000-4000-8000-000000000102', 'uri10@example.test');
insert into public.support_reports (id, user_id, description, portfolio_snapshot_enc)
  overriding system value values
  (910001, 'a0000000-0000-4000-8000-000000000101', 'synthetic', 'v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAA');
insert into public.snaptrade_users (user_id, snaptrade_user_id, user_secret_enc, created_at, last_active_at) values
  ('a0000000-0000-4000-8000-000000000101', 'st-old', 'v1:AAAA', now() - interval '200 days', now() - interval '90 days'),
  ('a0000000-0000-4000-8000-000000000102', 'st-new', 'v1:AAAA', now() - interval '200 days', now() - interval '5 days');

create temp view my_log as
  select * from public.support_access_log where reason like 'pgtap 10:%';

select throws_ok(
  $$ select support.problem_report_snapshot(910001, 'pgtap 10: unregistered') $$,
  '42501', 'not_a_registered_maintainer', 'an unregistered login cannot read a snapshot');
select is((select count(*)::integer from my_log), 0, 'a refused call logs nothing');

insert into support.maintainers (login) values (session_user);

select is(
  support.problem_report_snapshot(910001, 'pgtap 10: snapshot') ->> 'snapshot_enc',
  'v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  'returns the snapshot, still encrypted');
select results_eq(
  $$ select accessed_by, subject_user_id, report_id, scope from my_log where reason = 'pgtap 10: snapshot' $$,
  $$ values (session_user::text collate "default", 'a0000000-0000-4000-8000-000000000101'::uuid, 910001::bigint, 'problem_report_snapshot') $$,
  'a snapshot read logs one row with its own scope');
select throws_ok(
  $$ select support.problem_report_snapshot(910001, 'short') $$,
  '22023', 'reason_required', 'a reason is required');

select is(
  (select jsonb_agg(e ->> 'snaptrade_user_id')
   from jsonb_array_elements(support.snaptrade_inactive_users(60, 'pgtap 10: inactive')) e),
  '["st-old"]'::jsonb,
  'lists only users inactive for 60+ days');
select is(
  (select count(*)::integer from my_log where reason = 'pgtap 10: inactive' and scope = 'snaptrade_inactive_users'),
  1, 'the inactive-user report is logged');
select is(
  support.snaptrade_inactive_users(60, 'pgtap 10: inactive again')::text like '%user_secret%',
  false, 'never returns the encrypted secret');

set local role authenticated;
select throws_ok(
  $$ select support.problem_report_snapshot(910001, 'pgtap 10: as authenticated') $$,
  '42501', null, 'authenticated cannot read snapshots');
reset role;
set local role service_role;
select throws_ok(
  $$ select support.snaptrade_inactive_users(60, 'pgtap 10: as service_role') $$,
  '42501', null, 'service_role cannot call support functions');
reset role;

select * from finish();
rollback;
