-- M5 (#286) hardening: a sync can't be re-run back to back, and only the server
-- finishes a run.
-- Spec: docs/v1/spec-account-linking.md §4.2 sync_runs, §4.3, §6, §6.2, D7, D18.
--
-- Each sync costs 2 + 2 x (accounts) SnapTrade calls. The lease in begin_sync
-- stops two runs at once, but not one straight after another, and the browser's
-- auto-sync throttle is the browser's to keep. So:
--
-- * begin_sync refuses a new run while the caller's previous run started less
--   than 60 seconds ago (manual), or less than 15 minutes ago (auto_on_open),
--   with 'sync_cooldown' (P0001). An unexpired running run is still returned as
--   before (the route answers 409 sync_in_progress); the cooldown only applies
--   when a new run would start. api/_lib/dbError.ts maps it to 429.
-- * finish_sync becomes server-only, like the other sync writes: executable by
--   service_role alone, called from api/_lib/brokerageWriter.ts with p_user_id
--   from the caller's verified token. It checks ownership itself (the run must
--   be p_user_id's and running). A signed-in user can no longer end their own
--   lease through the Data API and start again at once.
--
-- Errors carry no user data.

-- ---------------------------------------------------------------------------
-- begin_sync: as before, plus the cooldown
-- ---------------------------------------------------------------------------
-- Same signature, so existing grants (authenticated) are kept.
create or replace function public.begin_sync(p_trigger text, p_portfolio_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_run public.sync_runs%rowtype;
  v_is_new boolean := false;
  v_last timestamptz;
  v_cooldown interval;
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
    -- Any earlier run counts, whatever its trigger or outcome: the cost is the same.
    select max(s.started_at) into v_last
    from public.sync_runs s
    where s.user_id = v_uid;
    -- Chosen in SQL first: a CASE inside the IF condition would end it at the
    -- CASE's own THEN.
    v_cooldown := case when p_trigger = 'auto_on_open' then interval '15 minutes' else interval '60 seconds' end;
    if v_last is not null and v_last > now() - v_cooldown then
      raise exception 'sync_cooldown' using errcode = 'P0001';
    end if;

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

-- ---------------------------------------------------------------------------
-- finish_sync: server-only
-- ---------------------------------------------------------------------------
drop function public.finish_sync(bigint, text, integer, integer, text);

-- Finishes one of p_user_id's running runs ('run_not_running' otherwise, which
-- includes another user's run).
create function public.finish_sync(
  p_user_id uuid,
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
begin
  if p_user_id is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_status is null or p_status not in ('ok', 'partial', 'error') then
    raise exception 'invalid_status' using errcode = '22023';
  end if;
  update public.sync_runs
  set status = p_status,
      finished_at = now(),
      accounts_synced = p_accounts_synced,
      snaptrade_calls = p_snaptrade_calls,
      error_code = p_error_code
  where id = p_run_id and user_id = p_user_id and status = 'running';
  if not found then
    raise exception 'run_not_running' using errcode = '22023';
  end if;
end;
$$;

revoke all on function public.finish_sync(uuid, bigint, text, integer, integer, text)
  from public, anon, authenticated, service_role;
grant execute on function public.finish_sync(uuid, bigint, text, integer, integer, text) to service_role;
