-- M3 database foundation, part 4: database functions (RPC).
-- Spec: docs/v1/spec-account-linking.md §4.3 (plus the RPC-only writes §4.1–4.2
-- name: rename_household, rename_portfolio, map_account, owner labels).
--
-- Every user-facing write function:
--   * is security definer with search_path = '' (every name schema-qualified);
--   * takes the caller from auth.uid(), never from arguments;
--   * checks the caller's role with private.household_role / require_role;
--   * runs in the caller's single transaction (a function call is atomic).
-- Errors: 'forbidden' (42501) covers both "no such row" and "no access", so a
-- caller can't probe for IDs in other households. Input problems use 22023,
-- uniqueness 23505. Messages are stable codes with no user data.
--
-- Execute grants are in 20261128120400_grants.sql.

-- ---------------------------------------------------------------------------
-- Internal helpers
-- ---------------------------------------------------------------------------

-- AppState must be an object with an integer `version` (AppState.version).
create function private.state_version(p_state jsonb)
returns integer
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_state is null or jsonb_typeof(p_state) <> 'object' then
    raise exception 'invalid_state' using errcode = '22023';
  end if;
  if coalesce(jsonb_typeof(p_state -> 'version'), '') <> 'number'
     or (p_state ->> 'version') !~ '^[0-9]{1,6}$' then
    raise exception 'invalid_state' using errcode = '22023';
  end if;
  return (p_state ->> 'version')::integer;
end;
$$;

-- Validates owner labels against the household's people; returns them de-duplicated.
create function private.checked_person_ids(p_household_id uuid, p_person_ids uuid[])
returns uuid[]
language plpgsql
stable
set search_path = ''
as $$
declare
  v_ids uuid[];
begin
  if p_person_ids is null then
    return '{}'::uuid[];
  end if;
  if exists (
    select 1
    from unnest(p_person_ids) as x(id)
    where x.id is null
       or not exists (
         select 1 from public.household_people hp
         where hp.id = x.id and hp.household_id = p_household_id
       )
  ) then
    raise exception 'unknown_person' using errcode = '22023';
  end if;
  select coalesce(array_agg(distinct x.id), '{}'::uuid[]) into v_ids from unnest(p_person_ids) as x(id);
  return v_ids;
end;
$$;

-- The household of a portfolio, or 'forbidden' if it doesn't exist.
create function private.portfolio_household(p_portfolio_id uuid)
returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  v_household_id uuid;
begin
  select p.household_id into v_household_id from public.portfolios p where p.id = p_portfolio_id;
  if v_household_id is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  return v_household_id;
end;
$$;

-- 'forbidden' unless the caller linked this account.
create function private.require_linker(p_linked_account_id text, p_uid uuid)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.linked_accounts la
    where la.id = p_linked_account_id and la.user_id = p_uid
  ) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Households
-- ---------------------------------------------------------------------------

-- Household + owner membership + a person for the caller.
create function public.create_household(p_name text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
begin
  return private.create_household_for(v_uid, p_name);
end;
$$;

create function public.rename_household(p_household_id uuid, p_name text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
begin
  perform private.require_role(p_household_id, 'owner');
  update public.households set name = p_name where id = p_household_id;
  perform private.log_event(p_household_id, v_uid, 'household_renamed', p_household_id::text);
end;
$$;

-- Owner labels (household_people): editor or above.
create function public.add_person(p_household_id uuid, p_name text, p_user_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  perform private.require_uid();
  perform private.require_role(p_household_id, 'editor');
  if p_user_id is not null and not exists (
    select 1 from public.household_members m
    where m.household_id = p_household_id and m.user_id = p_user_id
  ) then
    raise exception 'not_a_member' using errcode = '22023';
  end if;
  insert into public.household_people (household_id, name, user_id)
  values (p_household_id, p_name, p_user_id)
  returning id into v_id;
  return v_id;
end;
$$;

create function public.rename_person(p_person_id uuid, p_name text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_household_id uuid;
begin
  perform private.require_uid();
  select hp.household_id into v_household_id from public.household_people hp where hp.id = p_person_id;
  if v_household_id is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform private.require_role(v_household_id, 'editor');
  update public.household_people set name = p_name where id = p_person_id;
end;
$$;

-- Removes the label everywhere it's used in the household, in the same transaction.
create function public.remove_person(p_person_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_household_id uuid;
begin
  perform private.require_uid();
  select hp.household_id into v_household_id from public.household_people hp where hp.id = p_person_id;
  if v_household_id is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  perform private.require_role(v_household_id, 'editor');
  update public.account_assignments
  set owner_person_ids = array_remove(owner_person_ids, p_person_id)
  where household_id = v_household_id and p_person_id = any (owner_person_ids);
  delete from public.household_people where id = p_person_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Portfolios
-- ---------------------------------------------------------------------------

create function public.create_portfolio(p_household_id uuid, p_name text, p_state jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_version integer;
  v_id uuid;
begin
  perform private.require_role(p_household_id, 'editor');
  v_version := private.state_version(p_state);
  insert into public.portfolios (household_id, name, state, schema_version, created_by, updated_by)
  values (p_household_id, p_name, p_state, v_version, v_uid, v_uid)
  returning id into v_id;
  perform private.log_event(p_household_id, v_uid, 'portfolio_created', v_id::text);
  return v_id;
end;
$$;

create function public.rename_portfolio(p_portfolio_id uuid, p_name text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_household_id uuid := private.portfolio_household(p_portfolio_id);
begin
  perform private.require_role(v_household_id, 'editor');
  update public.portfolios set name = p_name, updated_by = v_uid, updated_at = now()
  where id = p_portfolio_id;
  perform private.log_event(v_household_id, v_uid, 'portfolio_renamed', p_portfolio_id::text);
end;
$$;

-- Cascades to the portfolio's assignments, snapshots and alert settings.
create function public.delete_portfolio(p_portfolio_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_household_id uuid := private.portfolio_household(p_portfolio_id);
begin
  perform private.require_role(v_household_id, 'editor');
  delete from public.portfolios where id = p_portfolio_id;
  perform private.log_event(v_household_id, v_uid, 'portfolio_deleted', p_portfolio_id::text);
end;
$$;

-- Optimistic-concurrency save (spec §5.4).
--   p_mappings: {"<linked_account_id>": "<account_id>" | null, ...} for linked
--   accounts assigned to this portfolio. Applied in the same transaction as the
--   state, so creating an account and mapping to it can't leave an orphan.
-- Returns {"status":"ok","revision":n} or
--         {"status":"conflict","portfolio":{...current row...}} (nothing written).
create function public.save_portfolio(
  p_portfolio_id uuid,
  p_seen_revision bigint,
  p_state jsonb,
  p_mappings jsonb default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_household_id uuid := private.portfolio_household(p_portfolio_id);
  v_version integer;
  v_row public.portfolios%rowtype;
  v_key text;
  v_value jsonb;
begin
  -- Check access before taking the row lock.
  perform private.require_role(v_household_id, 'editor');
  v_version := private.state_version(p_state);
  if p_mappings is not null and jsonb_typeof(p_mappings) <> 'object' then
    raise exception 'invalid_mappings' using errcode = '22023';
  end if;

  -- Serializes concurrent saves of one portfolio: the second waits here, then
  -- sees the first one's revision and gets a conflict.
  select * into v_row from public.portfolios where id = p_portfolio_id for update;

  if p_seen_revision is distinct from v_row.revision then
    return jsonb_build_object(
      'status', 'conflict',
      'portfolio', jsonb_build_object(
        'id', v_row.id,
        'household_id', v_row.household_id,
        'name', v_row.name,
        'state', v_row.state,
        'schema_version', v_row.schema_version,
        'revision', v_row.revision,
        'updated_by', v_row.updated_by,
        'updated_at', v_row.updated_at
      )
    );
  end if;

  for v_key, v_value in select m.key, m.value from jsonb_each(coalesce(p_mappings, '{}')) as m loop
    if jsonb_typeof(v_value) not in ('string', 'null') then
      raise exception 'invalid_mappings' using errcode = '22023';
    end if;
    update public.account_assignments
    set account_id = v_value #>> '{}'
    where linked_account_id = v_key
      and household_id = v_household_id
      and portfolio_id = p_portfolio_id;
    if not found then
      raise exception 'not_assigned' using errcode = '22023';
    end if;
  end loop;

  update public.portfolios
  set state = p_state,
      schema_version = v_version,
      revision = revision + 1,
      updated_by = v_uid,
      updated_at = now()
  where id = p_portfolio_id
  returning * into v_row;

  return jsonb_build_object('status', 'ok', 'revision', v_row.revision);
end;
$$;

-- ---------------------------------------------------------------------------
-- Account assignments (spec §4.2, spec-households R4)
-- ---------------------------------------------------------------------------

-- Linker only, and editor or above in the target household. At most one
-- portfolio per household ('already_assigned'; use move_account instead).
-- Owner labels default to the linker's own person in that household.
create function public.assign_account(
  p_linked_account_id text,
  p_portfolio_id uuid,
  p_owner_person_ids uuid[] default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_household_id uuid;
  v_owners uuid[];
begin
  perform private.require_linker(p_linked_account_id, v_uid);
  v_household_id := private.portfolio_household(p_portfolio_id);
  perform private.require_role(v_household_id, 'editor');

  if p_owner_person_ids is null then
    v_owners := array(
      select hp.id from public.household_people hp
      where hp.household_id = v_household_id and hp.user_id = v_uid
    );
  else
    v_owners := private.checked_person_ids(v_household_id, p_owner_person_ids);
  end if;

  if exists (
    select 1 from public.account_assignments aa
    where aa.linked_account_id = p_linked_account_id and aa.household_id = v_household_id
  ) then
    raise exception 'already_assigned' using errcode = '23505';
  end if;

  insert into public.account_assignments
    (linked_account_id, household_id, portfolio_id, owner_person_ids, assigned_by, assigned_at)
  values
    (p_linked_account_id, v_household_id, p_portfolio_id, v_owners, v_uid, now());

  perform private.log_event(v_household_id, v_uid, 'account_assigned', p_linked_account_id);
end;
$$;

-- Linker only, and editor or above in that household.
create function public.unassign_account(p_linked_account_id text, p_household_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
begin
  perform private.require_linker(p_linked_account_id, v_uid);
  perform private.require_role(p_household_id, 'editor');
  delete from public.account_assignments
  where linked_account_id = p_linked_account_id and household_id = p_household_id;
  if not found then
    raise exception 'not_assigned' using errcode = '22023';
  end if;
  perform private.log_event(p_household_id, v_uid, 'account_unassigned', p_linked_account_id);
end;
$$;

-- Any editor (or above) of the household moves an account between its
-- portfolios. A move clears the mapping.
create function public.move_account(p_linked_account_id text, p_portfolio_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_household_id uuid := private.portfolio_household(p_portfolio_id);
  v_current uuid;
begin
  perform private.require_role(v_household_id, 'editor');
  select aa.portfolio_id into v_current
  from public.account_assignments aa
  where aa.linked_account_id = p_linked_account_id and aa.household_id = v_household_id
  for update;
  if v_current is null then
    raise exception 'not_assigned' using errcode = '22023';
  end if;
  if v_current = p_portfolio_id then
    return;
  end if;
  update public.account_assignments
  set portfolio_id = p_portfolio_id, account_id = null
  where linked_account_id = p_linked_account_id and household_id = v_household_id;
  perform private.log_event(v_household_id, v_uid, 'account_moved', p_linked_account_id);
end;
$$;

-- Any editor maps an assigned linked account to an Account in the portfolio
-- (null clears the mapping).
create function public.map_account(p_linked_account_id text, p_portfolio_id uuid, p_account_id text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_household_id uuid;
begin
  perform private.require_uid();
  v_household_id := private.portfolio_household(p_portfolio_id);
  perform private.require_role(v_household_id, 'editor');
  update public.account_assignments
  set account_id = p_account_id
  where linked_account_id = p_linked_account_id
    and household_id = v_household_id
    and portfolio_id = p_portfolio_id;
  if not found then
    raise exception 'not_assigned' using errcode = '22023';
  end if;
end;
$$;

-- Any editor changes an assigned account's owner labels.
create function public.set_account_owners(
  p_linked_account_id text,
  p_household_id uuid,
  p_owner_person_ids uuid[]
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.require_uid();
  perform private.require_role(p_household_id, 'editor');
  update public.account_assignments
  set owner_person_ids = private.checked_person_ids(p_household_id, coalesce(p_owner_person_ids, '{}'))
  where linked_account_id = p_linked_account_id and household_id = p_household_id;
  if not found then
    raise exception 'not_assigned' using errcode = '22023';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Brokerage data written with the user's token (spec §4.3, §6)
-- ---------------------------------------------------------------------------

-- Linker only. Deletes the account's holdings and inserts the new set in one
-- transaction: any bad row (missing market_value, duplicate security_id, ...)
-- fails the call and leaves the previous holdings untouched. Keys other than
-- the holdings columns (e.g. a price) are ignored; price is never stored.
-- Returns the number of rows stored.
create function public.replace_holdings(p_linked_account_id text, p_rows jsonb, p_as_of timestamptz)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_count integer;
begin
  -- Lock the account row so two replaces of one account run one after the other.
  perform 1 from public.linked_accounts la
  where la.id = p_linked_account_id and la.user_id = v_uid
  for update;
  if not found then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_as_of is null then
    raise exception 'invalid_as_of' using errcode = '22023';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_rows) as e(v) where jsonb_typeof(e.v) <> 'object') then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;

  delete from public.holdings where linked_account_id = p_linked_account_id;

  insert into public.holdings
    (linked_account_id, security_id, ticker, figi, kind, cusip, description,
     units, market_value, cost_basis, as_of)
  select p_linked_account_id, r.security_id, r.ticker, r.figi, r.kind, r.cusip, r.description,
         r.units, r.market_value, r.cost_basis, p_as_of
  from jsonb_to_recordset(p_rows) as r(
    security_id text, ticker text, figi text, kind text, cusip text, description text,
    units numeric, market_value numeric, cost_basis numeric
  );
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Starts a sync run for the caller's own logins, or returns the caller's
-- existing running run whose lease hasn't expired. An expired lease no longer
-- blocks. 'cron' runs are written by the alert cron with the secret key (M6c),
-- not through this function.
-- Returns {"run_id", "is_new", "started_at", "lease_expires_at"}.
create function public.begin_sync(p_trigger text, p_portfolio_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_run public.sync_runs%rowtype;
  v_is_new boolean := false;
begin
  if p_trigger is null or p_trigger not in ('manual', 'auto_on_open') then
    raise exception 'invalid_trigger' using errcode = '22023';
  end if;
  if p_portfolio_id is not null then
    perform private.require_role(private.portfolio_household(p_portfolio_id), 'editor');
  end if;

  -- One begin_sync per user at a time, so two tabs can't both start a run.
  perform pg_advisory_xact_lock(hashtextextended('drift.begin_sync:' || v_uid::text, 0));

  select * into v_run
  from public.sync_runs s
  where s.user_id = v_uid and s.status = 'running' and s.lease_expires_at > now()
  order by s.started_at desc
  limit 1;

  if not found then
    insert into public.sync_runs (user_id, portfolio_id, trigger, started_at, lease_expires_at, status)
    values (v_uid, p_portfolio_id, p_trigger, now(), now() + interval '2 minutes', 'running')
    returning * into v_run;
    v_is_new := true;
  end if;

  return jsonb_build_object(
    'run_id', v_run.id,
    'is_new', v_is_new,
    'started_at', v_run.started_at,
    'lease_expires_at', v_run.lease_expires_at
  );
end;
$$;

-- Finishes one of the caller's running runs ('run_not_running' otherwise).
create function public.finish_sync(
  p_run_id bigint,
  p_status text,
  p_accounts_synced integer default null,
  p_snaptrade_calls integer default null,
  p_error_code text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
begin
  if p_status is null or p_status not in ('ok', 'partial', 'error') then
    raise exception 'invalid_status' using errcode = '22023';
  end if;
  update public.sync_runs
  set status = p_status,
      finished_at = now(),
      accounts_synced = p_accounts_synced,
      snaptrade_calls = p_snaptrade_calls,
      error_code = p_error_code
  where id = p_run_id and user_id = v_uid and status = 'running';
  if not found then
    raise exception 'run_not_running' using errcode = '22023';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Server helpers used by api/v1/
-- ---------------------------------------------------------------------------

-- Keep-alive target for the daily cron (publishable key). Reads no data.
create function public.health_ping()
returns boolean
language sql
stable
set search_path = ''
as $$
  select true;
$$;

-- Fixed-window rate limit. Counts this call in the current window for p_key
-- and returns true while the count is within p_max. Secret key only.
create function public.check_rate_limit(p_key text, p_window_seconds integer, p_max integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_window_start timestamptz;
  v_count integer;
begin
  if p_key is null or char_length(p_key) not between 1 and 200
     or p_window_seconds is null or p_window_seconds < 1
     or p_max is null or p_max < 0 then
    raise exception 'invalid_rate_limit' using errcode = '22023';
  end if;

  v_window_start := to_timestamp(
    floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds
  );

  insert into public.rate_limits as rl (key, window_start, count)
  values (p_key, v_window_start, 1)
  on conflict (key, window_start) do update set count = rl.count + 1
  returning rl.count into v_count;

  return v_count <= p_max;
end;
$$;

-- Deletes windows older than p_older_than (daily prune). Secret key only.
create function public.prune_rate_limits(p_older_than interval default interval '1 day')
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  delete from public.rate_limits where window_start < now() - p_older_than;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
