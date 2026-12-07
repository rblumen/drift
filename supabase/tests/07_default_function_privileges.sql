-- Default function privileges (migration
-- 20261207130000_default_function_privileges_public.sql; security audit S8).
-- A function created by postgres without any explicit revoke or grant must not
-- be executable by PUBLIC, anon, authenticated or service_role, in any schema.
-- Synthetic objects only. Everything runs in one transaction and is rolled back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select * from no_plan();

select is(
  (select count(*)::integer from pg_default_acl d
   where d.defaclrole = 'postgres'::regrole
     and d.defaclobjtype = 'f'
     and d.defaclnamespace = 0
     and not exists (select 1 from aclexplode(d.defaclacl) a where a.grantee = 0)),
  1,
  'postgres has a global default ACL for functions with no grant to PUBLIC'
);

create function public.zz_default_priv_probe() returns integer
language sql
set search_path = ''
as $$ select 1 $$;

create function private.zz_default_priv_probe() returns integer
language sql
set search_path = ''
as $$ select 1 $$;

select is_empty(
  $$ select r.rolname || ' ' || n.nspname
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     cross join (values ('anon'), ('authenticated'), ('service_role')) as r(rolname)
     where p.proname = 'zz_default_priv_probe'
       and has_function_privilege(r.rolname, p.oid, 'EXECUTE') $$,
  'a new function is executable by none of anon, authenticated, service_role without an explicit grant'
);

select is(
  (select count(*)::integer
   from pg_proc p
   where p.proname = 'zz_default_priv_probe' and p.proacl is not null
     and not exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0)),
  2,
  'a new function has an explicit ACL with no EXECUTE grant to PUBLIC, in public and private'
);

select * from finish();
rollback;
