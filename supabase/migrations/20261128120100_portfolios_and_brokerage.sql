-- M3 database foundation, part 2: portfolios and brokerage data.
-- Spec: docs/v1/spec-account-linking.md §4.2; docs/v1/spec-households.md R3–R5, R8.
--
-- One writer per column (D7): brokerage_logins, linked_accounts, holdings,
-- sync_runs and portfolio_snapshots are server-written; users write portfolios,
-- assignments and owner labels only through the RPCs in 20261128120300_rpcs.sql.

-- ---------------------------------------------------------------------------
-- portfolios
-- ---------------------------------------------------------------------------
create table public.portfolios (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 100),
  -- The AppState that appStateSchema validates (src/ingest/schema.ts).
  state jsonb not null check (jsonb_typeof(state) = 'object'),
  -- Mirrors AppState.version.
  schema_version integer not null,
  -- Incremented on every save; optimistic concurrency (spec §5.4).
  revision bigint not null default 0,
  created_by uuid,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  -- Backs the composite FK from account_assignments.
  unique (id, household_id)
);
create index portfolios_household_id_idx on public.portfolios (household_id);
alter table public.portfolios enable row level security;

create policy portfolios_select_member on public.portfolios
  for select to authenticated
  using ((select private.household_role(household_id)) is not null);

-- ---------------------------------------------------------------------------
-- brokerage_logins (one row per SnapTrade connection; server-written)
-- ---------------------------------------------------------------------------
create table public.brokerage_logins (
  id text primary key,                 -- SnapTrade authorization ID
  user_id uuid not null references auth.users (id) on delete cascade,  -- the linker
  institution text not null,
  status text not null check (status in ('ok', 'needs_reauth', 'error')),
  created_at timestamptz not null default now(),
  unique (id, user_id)
);
create index brokerage_logins_user_id_idx on public.brokerage_logins (user_id);
alter table public.brokerage_logins enable row level security;

-- ---------------------------------------------------------------------------
-- linked_accounts (one row per real account; server-written)
-- ---------------------------------------------------------------------------
create table public.linked_accounts (
  id text primary key,                 -- SnapTrade account ID
  login_id text not null,
  user_id uuid not null,               -- the linker, denormalized for RLS
  institution text not null,
  name text,
  account_type text,                   -- SnapTrade raw_type
  mask text,                           -- last 4 of SnapTrade's number
  last_synced_at timestamptz,
  -- Composite FK keeps user_id equal to the login's linker.
  foreign key (login_id, user_id) references public.brokerage_logins (id, user_id) on delete cascade
);
create index linked_accounts_login_idx on public.linked_accounts (login_id, user_id);
create index linked_accounts_user_id_idx on public.linked_accounts (user_id);
alter table public.linked_accounts enable row level security;

-- ---------------------------------------------------------------------------
-- account_assignments (which portfolio a linked account feeds; user-written via RPC)
-- ---------------------------------------------------------------------------
create table public.account_assignments (
  linked_account_id text not null references public.linked_accounts (id) on delete cascade,
  household_id uuid not null references public.households (id) on delete cascade,
  portfolio_id uuid not null,
  account_id text,                     -- Account.id inside the portfolio's AppState; null until mapped
  owner_person_ids uuid[] not null default '{}',
  assigned_by uuid,
  assigned_at timestamptz not null default now(),
  -- At most one portfolio per household; any number of households.
  primary key (linked_account_id, household_id),
  -- The portfolio must belong to that household.
  foreign key (portfolio_id, household_id) references public.portfolios (id, household_id) on delete cascade
);
create index account_assignments_household_id_idx on public.account_assignments (household_id);
create index account_assignments_portfolio_idx on public.account_assignments (portfolio_id, household_id);
alter table public.account_assignments enable row level security;

create policy account_assignments_select_member on public.account_assignments
  for select to authenticated
  using ((select private.household_role(household_id)) is not null);

-- ---------------------------------------------------------------------------
-- account_duplicates (per-household suggestions and "not the same" answers)
-- ---------------------------------------------------------------------------
create table public.account_duplicates (
  household_id uuid not null references public.households (id) on delete cascade,
  linked_account_id text not null,
  other_linked_account_id text not null,
  status text not null check (status in ('suggested', 'rejected')),
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (household_id, linked_account_id, other_linked_account_id),
  -- One row per pair.
  check (linked_account_id < other_linked_account_id),
  -- Both accounts must be assigned in this household (spec-households R5.2).
  -- When either assignment goes, the suggestion goes with it, so a row never
  -- names an account the household can't see.
  foreign key (linked_account_id, household_id)
    references public.account_assignments (linked_account_id, household_id) on delete cascade,
  foreign key (other_linked_account_id, household_id)
    references public.account_assignments (linked_account_id, household_id) on delete cascade
);
create index account_duplicates_other_idx on public.account_duplicates (other_linked_account_id, household_id);
alter table public.account_duplicates enable row level security;

create policy account_duplicates_select_member on public.account_duplicates
  for select to authenticated
  using ((select private.household_role(household_id)) is not null);

-- Candidates come only from different brokerage logins (spec-households R5.1).
create function private.check_duplicate_logins()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (select la.login_id from public.linked_accounts la where la.id = new.linked_account_id)
     = (select la.login_id from public.linked_accounts la where la.id = new.other_linked_account_id) then
    raise exception 'duplicate_same_login' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger account_duplicates_check_logins
  before insert or update on public.account_duplicates
  for each row execute function private.check_duplicate_logins();

-- ---------------------------------------------------------------------------
-- holdings (latest positions per linked account; written only by replace_holdings)
-- ---------------------------------------------------------------------------
create table public.holdings (
  linked_account_id text not null references public.linked_accounts (id) on delete cascade,
  security_id text not null check (char_length(security_id) between 1 and 200),  -- instrument.id or CASH:<currency>
  ticker text,
  figi text,
  kind text,
  cusip text,
  description text,
  units numeric,
  -- Units x price at sync time. Price itself is never stored (spec §11 Q6).
  market_value numeric not null,
  cost_basis numeric,
  as_of timestamptz not null,
  primary key (linked_account_id, security_id)
);
alter table public.holdings enable row level security;

-- ---------------------------------------------------------------------------
-- sync_runs (monitoring log; IDs, codes and timings only)
-- ---------------------------------------------------------------------------
create table public.sync_runs (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  portfolio_id uuid references public.portfolios (id) on delete set null,
  trigger text not null check (trigger in ('manual', 'auto_on_open', 'cron')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  lease_expires_at timestamptz not null,
  status text not null check (status in ('running', 'ok', 'partial', 'error')),
  accounts_synced integer check (accounts_synced >= 0),
  snaptrade_calls integer check (snaptrade_calls >= 0),
  -- A code, never a message that could contain holdings.
  error_code text check (error_code ~ '^[a-z0-9_.:-]{1,64}$')
);
create index sync_runs_user_started_idx on public.sync_runs (user_id, started_at desc);
create index sync_runs_portfolio_id_idx on public.sync_runs (portfolio_id);
alter table public.sync_runs enable row level security;

create policy sync_runs_select_own on public.sync_runs
  for select to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- portfolio_snapshots (daily drift history; weights only; server-written)
-- ---------------------------------------------------------------------------
create table public.portfolio_snapshots (
  portfolio_id uuid not null references public.portfolios (id) on delete cascade,
  snapshot_date date not null,
  taken_at timestamptz not null,
  source text not null check (source in ('cron', 'sync')),
  classes jsonb not null,              -- per class: weight, target, tolerance, drift, state
  in_band boolean not null,
  engine_sha text not null,
  primary key (portfolio_id, snapshot_date)
);
alter table public.portfolio_snapshots enable row level security;

-- Visible to whoever can see the portfolio (portfolios' own RLS applies).
create policy portfolio_snapshots_select_member on public.portfolio_snapshots
  for select to authenticated
  using (exists (select 1 from public.portfolios p where p.id = portfolio_id));

-- ---------------------------------------------------------------------------
-- alert_checks (drift alert settings, §5.13)
-- ---------------------------------------------------------------------------
create table public.alert_checks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  portfolio_id uuid not null references public.portfolios (id) on delete cascade,
  schedule text not null check (schedule in ('daily', 'weekly', 'monthly')),
  day smallint,
  rule text not null default 'persistence' check (rule in ('instant', 'persistence', 'average')),
  window_days smallint not null default 5 check (window_days between 1 and 366),
  min_days smallint not null default 3 check (min_days >= 1),
  class_overrides jsonb,
  enabled boolean not null default true,
  episodes jsonb not null default '{}',
  last_run_at timestamptz,
  last_notified_at timestamptz,
  last_result text check (last_result in ('in_band', 'drift', 'waiting', 'error')),
  created_at timestamptz not null default now(),
  check (min_days <= window_days),
  check (
    day is null
    or (schedule = 'weekly' and day between 0 and 6)
    or (schedule = 'monthly' and day between 1 and 28)
  )
);
create index alert_checks_user_id_idx on public.alert_checks (user_id);
create index alert_checks_portfolio_id_idx on public.alert_checks (portfolio_id);
alter table public.alert_checks enable row level security;

-- Own rows, and only for a portfolio in a household you belong to. Users write
-- settings columns only (column grants); the cron writes episodes and last_*
-- with the secret key.
create policy alert_checks_select_own on public.alert_checks
  for select to authenticated
  using (
    user_id = (select auth.uid())
    and exists (select 1 from public.portfolios p where p.id = portfolio_id)
  );

create policy alert_checks_insert_own on public.alert_checks
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.portfolios p where p.id = portfolio_id)
  );

create policy alert_checks_update_own on public.alert_checks
  for update to authenticated
  using (
    user_id = (select auth.uid())
    and exists (select 1 from public.portfolios p where p.id = portfolio_id)
  )
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.portfolios p where p.id = portfolio_id)
  );

create policy alert_checks_delete_own on public.alert_checks
  for delete to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- Linked-account visibility (spec §4.2, spec-households R4)
-- ---------------------------------------------------------------------------

-- Linked accounts the caller may see: their own (as linker), plus accounts
-- assigned in a household they belong to. Assignments in other households
-- are never consulted, so nothing reveals them.
create function private.visible_linked_account_ids()
returns setof text
language sql
stable
security definer
set search_path = ''
as $$
  select la.id
  from public.linked_accounts la
  where la.user_id = (select auth.uid())
  union
  select aa.linked_account_id
  from public.account_assignments aa
  join public.household_members m on m.household_id = aa.household_id
  where m.user_id = (select auth.uid());
$$;

create function private.visible_login_ids()
returns setof text
language sql
stable
security definer
set search_path = ''
as $$
  select bl.id
  from public.brokerage_logins bl
  where bl.user_id = (select auth.uid())
  union
  select la.login_id
  from public.linked_accounts la
  where la.id in (select private.visible_linked_account_ids());
$$;

create policy brokerage_logins_select_visible on public.brokerage_logins
  for select to authenticated
  using (id in (select private.visible_login_ids()));

create policy linked_accounts_select_visible on public.linked_accounts
  for select to authenticated
  using (id in (select private.visible_linked_account_ids()));

create policy holdings_select_visible on public.holdings
  for select to authenticated
  using (linked_account_id in (select private.visible_linked_account_ids()));

-- ---------------------------------------------------------------------------
-- Leaving or being removed (spec-households R8.1)
-- ---------------------------------------------------------------------------

-- When a member leaves (or is removed, or their profile is deleted), every
-- linked account they linked is unassigned from that household. When the last
-- member goes, the household (and its portfolios) is deleted, so no household
-- is left with data and nobody to see it.
create function private.after_member_removed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.account_assignments aa
  where aa.household_id = old.household_id
    and aa.linked_account_id in (
      select la.id from public.linked_accounts la where la.user_id = old.user_id
    );

  if not exists (select 1 from public.household_members m where m.household_id = old.household_id) then
    delete from public.households h where h.id = old.household_id;
  end if;
  return old;
end;
$$;

create trigger household_members_after_removed
  after delete on public.household_members
  for each row execute function private.after_member_removed();
