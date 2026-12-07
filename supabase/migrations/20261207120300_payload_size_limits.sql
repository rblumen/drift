-- Size limits on JSON and text that users write (spec-account-linking §4.2, §5.4).
--
-- Any editor could store a multi-megabyte portfolio state, mappings payload or
-- account mapping, and every portfolio save is broadcast over Realtime to each
-- member's open sessions. Real AppStates are a few kilobytes, so the limits
-- below are generous:
--
--   portfolios.state               1 MiB   (create_portfolio, save_portfolio)
--   save_portfolio p_mappings      256 KiB
--   one account mapping            1 KiB   (an AppState Account.id; map_account
--                                           and each save_portfolio mapping)
--   alert_checks.class_overrides   64 KiB  (written directly, column grants)
--
-- Sizes are bytes of the JSON text (octet_length(x::text)), which is what
-- crosses the wire; pg_column_size would measure the compressed value and let
-- highly repetitive payloads through.
--
-- RPCs raise 'payload_too_large' (22023) after the role check, so a non-member
-- still gets 'forbidden'. The client treats 22xxx as permanent: the save is
-- not retried (src/sync/api.ts toSyncError).
--
-- The check constraints back the RPC checks for writes that don't go through
-- them (service_role, and alert_checks, which users write directly). They are
-- added NOT VALID: Postgres enforces them on every insert and update from now
-- on but does not scan existing rows, so this migration can't fail on data it
-- hasn't seen. An existing oversized row would have to be shrunk before its
-- next update. Once production is checked, `alter table ... validate
-- constraint ...` makes them fully valid.
--
-- Same signatures; create or replace keeps the grants. Function bodies are
-- otherwise unchanged from 20261128120300_rpcs.sql.

-- ---------------------------------------------------------------------------
-- Constraints
-- ---------------------------------------------------------------------------
alter table public.portfolios
  add constraint portfolios_state_size
  check (octet_length(state::text) <= 1048576) not valid;

alter table public.alert_checks
  add constraint alert_checks_class_overrides_size
  check (class_overrides is null or octet_length(class_overrides::text) <= 65536) not valid;

-- ---------------------------------------------------------------------------
-- RPCs
-- ---------------------------------------------------------------------------
create or replace function public.create_portfolio(p_household_id uuid, p_name text, p_state jsonb)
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
  if octet_length(p_state::text) > 1048576 then
    raise exception 'payload_too_large' using errcode = '22023';
  end if;
  v_version := private.state_version(p_state);
  insert into public.portfolios (household_id, name, state, schema_version, created_by, updated_by)
  values (p_household_id, p_name, p_state, v_version, v_uid, v_uid)
  returning id into v_id;
  perform private.log_event(p_household_id, v_uid, 'portfolio_created', v_id::text);
  return v_id;
end;
$$;

create or replace function public.save_portfolio(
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
  if octet_length(p_state::text) > 1048576 or octet_length(p_mappings::text) > 262144 then
    raise exception 'payload_too_large' using errcode = '22023';
  end if;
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
    if octet_length(v_value #>> '{}') > 1024 then
      raise exception 'payload_too_large' using errcode = '22023';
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

create or replace function public.map_account(p_linked_account_id text, p_portfolio_id uuid, p_account_id text)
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
  if octet_length(p_account_id) > 1024 then
    raise exception 'payload_too_large' using errcode = '22023';
  end if;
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
