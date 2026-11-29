-- M3 database foundation, part 1: households and access.
-- Spec: docs/v1/spec-account-linking.md §4 and §4.1; docs/v1/spec-households.md R1.
--
-- Conventions for every Drift migration:
--   * Every table has RLS enabled.
--   * Nothing is granted implicitly. Both hosted projects have "automatically
--     grant API access to new tables" off, and the statements below make local
--     (and any other) environment behave the same. All grants are explicit, in
--     20261128120400_grants.sql.
--   * Users write only through security-definer RPCs (D7) that take the caller
--     from auth.uid() and check private.household_role().
--   * Errors raised by Drift functions use a stable snake_case message
--     ('forbidden', 'not_assigned', ...) and carry no user data.

create extension if not exists citext with schema extensions;

-- No implicit privileges on anything postgres creates in public from here on.
alter default privileges for role postgres in schema public
  revoke all on tables from anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke all on functions from anon, authenticated, service_role;

-- Helpers that policies and RPCs use. Not exposed through the Data API
-- (only public and graphql_public are, supabase/config.toml [api].schemas).
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- households
-- ---------------------------------------------------------------------------
create table public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 100),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);
create index households_created_by_idx on public.households (created_by);
alter table public.households enable row level security;

-- ---------------------------------------------------------------------------
-- household_members
-- ---------------------------------------------------------------------------
create table public.household_members (
  household_id uuid not null references public.households (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('owner', 'editor', 'viewer')),
  display_name text not null check (char_length(display_name) between 1 and 100),
  invited_by uuid,
  created_at timestamptz not null default now(),
  primary key (household_id, user_id)
);
create index household_members_user_id_idx on public.household_members (user_id);
alter table public.household_members enable row level security;

-- The caller's role in a household, or null. Security definer so policies on
-- household_members itself don't recurse. Roles are never read from JWT claims.
create function private.household_role(p_household_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select m.role
  from public.household_members m
  where m.household_id = p_household_id
    and m.user_id = (select auth.uid());
$$;

create function private.role_rank(p_role text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case p_role when 'owner' then 3 when 'editor' then 2 when 'viewer' then 1 else 0 end;
$$;

-- Raises 'forbidden' unless the caller has at least p_min_role in the household.
create function private.require_role(p_household_id uuid, p_min_role text)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text := private.household_role(p_household_id);
begin
  if v_role is null or private.role_rank(v_role) < private.role_rank(p_min_role) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return v_role;
end;
$$;

-- The caller's user ID, or 'not_authenticated'.
create function private.require_uid()
returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '42501';
  end if;
  return v_uid;
end;
$$;

create policy households_select_member on public.households
  for select to authenticated
  using ((select private.household_role(id)) is not null);

create policy household_members_select_member on public.household_members
  for select to authenticated
  using ((select private.household_role(household_id)) is not null);

-- Every household with members keeps at least one owner (spec-households R1.3).
-- Removing the last member is allowed; the household is then deleted
-- (private.after_member_removed, next migration). Deleting the household
-- itself cascades to its members and is always allowed.
create function private.protect_last_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.role <> 'owner' then
    if tg_op = 'DELETE' then
      return old;
    end if;
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if new.role = 'owner' then
      return new;
    end if;
    if not exists (
      select 1 from public.household_members m
      where m.household_id = old.household_id and m.role = 'owner' and m.user_id <> old.user_id
    ) then
      raise exception 'last_owner' using errcode = '23514';
    end if;
    return new;
  end if;

  -- DELETE
  if not exists (select 1 from public.households h where h.id = old.household_id) then
    return old;
  end if;
  if exists (
    select 1 from public.household_members m
    where m.household_id = old.household_id and m.user_id <> old.user_id
  ) and not exists (
    select 1 from public.household_members m
    where m.household_id = old.household_id and m.role = 'owner' and m.user_id <> old.user_id
  ) then
    raise exception 'last_owner' using errcode = '23514';
  end if;
  return old;
end;
$$;

create trigger household_members_protect_last_owner
  before update of role or delete on public.household_members
  for each row execute function private.protect_last_owner();

-- Keys never change; a membership moves by delete + insert.
create function private.forbid_key_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'immutable_key' using errcode = '23514';
end;
$$;

create trigger household_members_immutable_key
  before update of household_id, user_id on public.household_members
  for each row execute function private.forbid_key_update();

-- ---------------------------------------------------------------------------
-- profiles
-- ---------------------------------------------------------------------------
create table public.profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 100),
  announcements_opt_in boolean not null default false,
  terms_version text check (terms_version is null or char_length(terms_version) between 1 and 40),
  terms_accepted_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.profiles enable row level security;

-- Own row only. Other members read names from household_members.display_name
-- (see the PR for the open question about profiles.display_name).
create policy profiles_select_own on public.profiles
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy profiles_update_own on public.profiles
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- terms_accepted_at is set by the database when terms_version changes, so a
-- client can't backdate an acceptance (it has no grant on the column either).
create function private.stamp_terms_acceptance()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.terms_version is distinct from old.terms_version then
    new.terms_accepted_at := case when new.terms_version is null then null else now() end;
  end if;
  return new;
end;
$$;

create trigger profiles_stamp_terms
  before update on public.profiles
  for each row execute function private.stamp_terms_acceptance();

-- ---------------------------------------------------------------------------
-- household_invites (server-only: RLS on, no policies, no user grants)
-- ---------------------------------------------------------------------------
create table public.household_invites (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  email extensions.citext not null,
  role text not null check (role in ('owner', 'editor', 'viewer')),
  -- Hex SHA-256 of the invite token. The token itself is never stored.
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null default (now() + interval '7 days'),
  invited_by uuid references auth.users (id) on delete set null,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index household_invites_household_id_idx on public.household_invites (household_id);
create index household_invites_invited_by_idx on public.household_invites (invited_by);
alter table public.household_invites enable row level security;

-- ---------------------------------------------------------------------------
-- household_people (owner labels)
-- ---------------------------------------------------------------------------
create table public.household_people (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 100),
  user_id uuid references auth.users (id) on delete set null
);
create index household_people_household_id_idx on public.household_people (household_id);
create index household_people_user_id_idx on public.household_people (user_id);
alter table public.household_people enable row level security;

create policy household_people_select_member on public.household_people
  for select to authenticated
  using ((select private.household_role(household_id)) is not null);

-- ---------------------------------------------------------------------------
-- household_events (append-only audit log; no amounts or tickers)
-- ---------------------------------------------------------------------------
create table public.household_events (
  id bigint generated always as identity primary key,
  household_id uuid not null references public.households (id) on delete cascade,
  actor_id uuid,
  kind text not null check (kind ~ '^[a-z][a-z_]{0,63}$'),
  subject_id text,
  created_at timestamptz not null default now()
);
create index household_events_household_id_idx on public.household_events (household_id, created_at desc);
alter table public.household_events enable row level security;

create policy household_events_select_member on public.household_events
  for select to authenticated
  using ((select private.household_role(household_id)) is not null);

create function private.log_event(p_household_id uuid, p_actor_id uuid, p_kind text, p_subject_id text)
returns void
language sql
set search_path = ''
as $$
  insert into public.household_events (household_id, actor_id, kind, subject_id)
  values (p_household_id, p_actor_id, p_kind, p_subject_id);
$$;

-- ---------------------------------------------------------------------------
-- Personal household for every Drift user (spec §5.3, spec-households R1.1)
-- ---------------------------------------------------------------------------

-- Household + owner membership + a person for the user, in one transaction.
-- Shared by the auth.users trigger and public.create_household().
create function private.create_household_for(p_user_id uuid, p_name text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_household_id uuid;
  v_display_name text;
begin
  select p.display_name into v_display_name from public.profiles p where p.user_id = p_user_id;
  v_display_name := coalesce(v_display_name, 'Drift user');

  insert into public.households (name, created_by)
  values (p_name, p_user_id)
  returning id into v_household_id;

  insert into public.household_members (household_id, user_id, role, display_name)
  values (v_household_id, p_user_id, 'owner', v_display_name);

  insert into public.household_people (household_id, name, user_id)
  values (v_household_id, v_display_name, p_user_id);

  perform private.log_event(v_household_id, p_user_id, 'household_created', v_household_id::text);
  return v_household_id;
end;
$$;

-- Runs for every new auth user, however it was created (dashboard invite,
-- household invite, open signup later). The first portfolio is created by the
-- app on first sign-in (create_portfolio), from the browser's local portfolio
-- if there is one (spec §5.3), so no AppState default is duplicated in SQL.
create function private.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text;
begin
  v_name := left(coalesce(nullif(split_part(coalesce(new.email::text, ''), '@', 1), ''), 'Drift user'), 100);

  insert into public.profiles (user_id, display_name)
  values (new.id, v_name)
  on conflict (user_id) do nothing;

  perform private.create_household_for(new.id, 'Personal');
  return new;
end;
$$;

create trigger drift_on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_new_user();
