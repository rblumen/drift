-- M6c: what the daily alert cron needs from the database.
-- Spec: docs/v1/spec-account-linking.md §4.2 sync_runs / alert_checks, §5.13, D7, D18.
--
-- 1. begin_cron_sync(p_user_id): starts a 'cron' sync run for one user, or
--    returns that user's running run whose lease hasn't expired. The cron has
--    no user token, so it can't call begin_sync (which reads auth.uid()). This
--    one is executable by service_role alone and takes the user from the
--    server's configuration (the personal key's owner, spec §6.4), never from a
--    request. No cooldown: it runs once a day. It takes the same per-user lock
--    as begin_sync, so a manual sync and the cron can't both start a run.
-- 2. alert_checks.last_failure_notified_at: when the "couldn't finish" email
--    last went out, so it is sent at most once a week per alert (§5.13).
--    Server-written, like episodes and last_*: authenticated has no column
--    grant to insert or update it.
--
-- Everything else the cron does (reading the owner's portfolios and holdings,
-- writing portfolio_snapshots, updating alert_checks) uses table privileges
-- service_role already has (20261128120400_grants.sql).

alter table public.alert_checks add column last_failure_notified_at timestamptz;

create function public.begin_cron_sync(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.sync_runs%rowtype;
  v_is_new boolean := false;
begin
  if p_user_id is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  -- The lock begin_sync takes: one run starts per user at a time.
  perform pg_advisory_xact_lock(hashtextextended('drift.begin_sync:' || p_user_id::text, 0));

  select * into v_run
  from public.sync_runs s
  where s.user_id = p_user_id and s.status = 'running' and s.lease_expires_at > now()
  order by s.started_at desc
  limit 1;

  if not found then
    insert into public.sync_runs (user_id, portfolio_id, trigger, started_at, lease_expires_at, status)
    values (p_user_id, null, 'cron', now(), now() + interval '2 minutes', 'running')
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

revoke all on function public.begin_cron_sync(uuid) from public, anon, authenticated, service_role;
grant execute on function public.begin_cron_sync(uuid) to service_role;
