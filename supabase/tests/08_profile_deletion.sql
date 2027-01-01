-- Deleting a Drift user profile (20261226120000_profile_deletion.sql; spec §5.8,
-- spec-households R8.4). Exact privilege sets are asserted in 01.
--
-- Actors: dana (editor of Shared, owner of her personal household, has a linked
-- account in Shared and waitlist entries), olive (owner of Shared), bo (only
-- owner of "Bo & Cy", which has cy as a member).
-- Synthetic data only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

insert into auth.users (id, email) values
  ('a0000000-0000-4000-8000-000000000081', 'dana8@example.test'),
  ('a0000000-0000-4000-8000-000000000082', 'olive8@example.test'),
  ('a0000000-0000-4000-8000-000000000083', 'bo8@example.test'),
  ('a0000000-0000-4000-8000-000000000084', 'cy8@example.test');

insert into public.households (id, name, created_by) values
  ('b0000000-0000-4000-8000-000000000081', 'Shared', 'a0000000-0000-4000-8000-000000000082'),
  ('b0000000-0000-4000-8000-000000000083', 'Bo & Cy', 'a0000000-0000-4000-8000-000000000083');
insert into public.household_members (household_id, user_id, role, display_name) values
  ('b0000000-0000-4000-8000-000000000081', 'a0000000-0000-4000-8000-000000000082', 'owner', 'Olive'),
  ('b0000000-0000-4000-8000-000000000081', 'a0000000-0000-4000-8000-000000000081', 'editor', 'Dana'),
  ('b0000000-0000-4000-8000-000000000083', 'a0000000-0000-4000-8000-000000000083', 'owner', 'Bo'),
  ('b0000000-0000-4000-8000-000000000083', 'a0000000-0000-4000-8000-000000000084', 'editor', 'Cy');

insert into public.portfolios (id, household_id, name, state, schema_version) values
  ('c0000000-0000-4000-8000-000000000081', 'b0000000-0000-4000-8000-000000000081', 'Joint', '{"version": 1}', 1);
insert into public.brokerage_logins (id, user_id, institution, status) values
  ('login-dana8', 'a0000000-0000-4000-8000-000000000081', 'Brokerage A', 'ok');
insert into public.linked_accounts (id, login_id, user_id, institution, name, mask) values
  ('acct-dana8', 'login-dana8', 'a0000000-0000-4000-8000-000000000081', 'Brokerage A', 'IRA', '0000');
insert into public.account_assignments (linked_account_id, household_id, portfolio_id) values
  ('acct-dana8', 'b0000000-0000-4000-8000-000000000081', 'c0000000-0000-4000-8000-000000000081');
insert into public.waitlist (email, interest, user_id) values
  ('dana8@example.test', 'beta', null),
  ('other8@example.test', 'premium', 'a0000000-0000-4000-8000-000000000081'),
  ('olive8@example.test', 'beta', null);

create temp table dana_personal as
  select m.household_id from public.household_members m
  join public.households h on h.id = m.household_id
  where m.user_id = 'a0000000-0000-4000-8000-000000000081'
    and h.id <> 'b0000000-0000-4000-8000-000000000081';
select is((select count(*)::integer from dana_personal), 1, 'fixture: dana has a personal household');
grant select on dana_personal to service_role;

-- ---------------------------------------------------------------------------
-- Only the secret key may call it
-- ---------------------------------------------------------------------------
set local role authenticated;
select throws_ok(
  $$ select public.prepare_profile_deletion('a0000000-0000-4000-8000-000000000081') $$,
  '42501', null, 'authenticated cannot call prepare_profile_deletion');
select throws_ok(
  $$ select * from public.deletion_requests $$,
  '42501', null, 'authenticated cannot read deletion_requests');
reset role;

-- ---------------------------------------------------------------------------
-- deletion_requests: one row per user, fixed error codes only
-- ---------------------------------------------------------------------------
set local role service_role;
insert into public.deletion_requests (user_id) values ('a0000000-0000-4000-8000-000000000081');
select throws_ok(
  $$ insert into public.deletion_requests (user_id) values ('a0000000-0000-4000-8000-000000000081') $$,
  '23505', null, 'one deletion request per user');
select throws_ok(
  $$ update public.deletion_requests set last_error = 'Free text: VTI' where user_id = 'a0000000-0000-4000-8000-000000000081' $$,
  '23514', null, 'last_error holds a fixed code, never free text');

-- ---------------------------------------------------------------------------
-- The only owner of a household with other members is blocked (R8.4)
-- ---------------------------------------------------------------------------
select throws_ok(
  $$ select public.prepare_profile_deletion('a0000000-0000-4000-8000-000000000083') $$,
  'P0001', 'deletion_blocked', 'the only owner of a shared household is blocked');
select is(
  (select count(*)::integer from public.households where id = 'b0000000-0000-4000-8000-000000000083'),
  1, 'a blocked call deletes nothing');
select throws_ok(
  $$ select public.prepare_profile_deletion(null) $$,
  '22023', 'invalid_user', 'a user is required');

-- ---------------------------------------------------------------------------
-- dana: her personal household and waitlist rows go; Shared stays
-- ---------------------------------------------------------------------------
select is(
  public.prepare_profile_deletion('a0000000-0000-4000-8000-000000000081'),
  '{"households_deleted": 1, "waitlist_deleted": 2}'::jsonb,
  'deletes the sole-member household and both of her waitlist rows');
select is((select count(*)::integer from public.households where id in (select household_id from dana_personal)), 0,
  'her personal household is gone');
select is((select count(*)::integer from public.households where id = 'b0000000-0000-4000-8000-000000000081'), 1,
  'the shared household stays');
select is((select count(*)::integer from public.waitlist where email = 'olive8@example.test'), 1,
  'other people''s waitlist rows stay');
select is(
  public.prepare_profile_deletion('a0000000-0000-4000-8000-000000000081'),
  '{"households_deleted": 0, "waitlist_deleted": 0}'::jsonb,
  'idempotent: a second call finds nothing more to delete');
reset role;

-- ---------------------------------------------------------------------------
-- Then deleting the auth user cascades the rest (what the route does next)
-- ---------------------------------------------------------------------------
delete from auth.users where id = 'a0000000-0000-4000-8000-000000000081';
select is((select count(*)::integer from public.household_members where user_id = 'a0000000-0000-4000-8000-000000000081'), 0,
  'her memberships are gone');
select is((select count(*)::integer from public.account_assignments where linked_account_id = 'acct-dana8'), 0,
  'her linked account left the shared portfolio');
select is((select count(*)::integer from public.brokerage_logins where user_id = 'a0000000-0000-4000-8000-000000000081'), 0,
  'her brokerage rows are gone');
select is((select count(*)::integer from public.deletion_requests where user_id = 'a0000000-0000-4000-8000-000000000081'), 0,
  'the deletion request goes with the user, which marks it done');
select is((select count(*)::integer from public.household_members where household_id = 'b0000000-0000-4000-8000-000000000081'), 1,
  'the shared household keeps its other member');

select * from finish();
rollback;
