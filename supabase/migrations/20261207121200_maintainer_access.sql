-- Logged maintainer access (spec-account-linking D22; runbook "Maintainer access").
--
-- Maintainers read stored user data only through the functions in the
-- `support` schema below. Each one writes its support_access_log row and
-- returns its data in the same call, so a read through these functions cannot
-- happen without its log row (both commit, or neither does).
--
-- Identity. accessed_by is session_user: the login role the maintainer
-- connected as. SET ROLE does not change it, and SET SESSION AUTHORIZATION
-- needs superuser, which nobody has on hosted Supabase. Each maintainer gets a
-- personal login role (created by the owner, never in a migration, because it
-- carries a password), granted drift_support and registered in
-- support.maintainers. Calls from any unregistered login, including the shared
-- `postgres` role the dashboard uses, are refused.
--
-- What this does NOT do (do not overclaim it anywhere):
--   * It is not the only way to read user data. The `postgres` role (dashboard
--     SQL editor, migration URL) and the secret key (service_role, D18) can
--     still select from public tables directly, and nothing logs that. The
--     runbook forbids reading user data that way; the database can't enforce it.
--   * The append-only trigger stops UPDATE, DELETE and TRUNCATE on the log by
--     anyone, including the table owner, as long as the trigger exists. The
--     owner (postgres) can drop or disable it, or drop the table. It guards
--     against mistakes and against roles that aren't the owner, not the owner.
--   * A maintainer who calls a function inside BEGIN ... ROLLBACK sees the data
--     and rolls back the log row with it. The admin script runs each call in
--     autocommit; a hand-written session could roll back. Use the script.
--   * Function arguments (including the reason) can appear in Postgres
--     statement logs and pg_stat_statements: reasons must carry no financial data.

-- ---------------------------------------------------------------------------
-- Role and schema
-- ---------------------------------------------------------------------------
-- Roles are cluster-wide and survive a local `db reset`, so create only if missing.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'drift_support') then
    create role drift_support nologin;
  end if;
end
$$;

-- Not exposed through the Data API (config.toml [api].schemas, runbook §1.5).
create schema support;
revoke all on schema support from public;
grant usage on schema support to drift_support;

alter default privileges for role postgres in schema support
  revoke all on functions from public, anon, authenticated, service_role;
alter default privileges for role postgres in schema support
  revoke all on tables from public, anon, authenticated, service_role;

-- Login roles allowed to call the read functions. The owner adds a row when
-- creating a maintainer's login role (runbook), and removes it when they leave.
create table support.maintainers (
  login name primary key,
  added_at timestamptz not null default now()
);
alter table support.maintainers enable row level security;
revoke all on support.maintainers from public, anon, authenticated, service_role, drift_support;

-- ---------------------------------------------------------------------------
-- support_access_log: one more subject column, and append-only for everyone
-- ---------------------------------------------------------------------------
alter table public.support_access_log add column subject_portfolio_id uuid;

-- Only the support functions write the log; the secret key keeps read access.
revoke insert on public.support_access_log from service_role;

create function support.reject_log_change() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'support_access_log_is_append_only' using errcode = '55000';
end;
$$;
revoke all on function support.reject_log_change() from public, anon, authenticated, service_role;

-- Statement-level, so it fires even when no rows match, and for TRUNCATE.
create trigger support_access_log_append_only
  before update or delete or truncate on public.support_access_log
  for each statement execute function support.reject_log_change();
-- ALWAYS: also fires with session_replication_role = replica.
alter table public.support_access_log enable always trigger support_access_log_append_only;

-- ---------------------------------------------------------------------------
-- Logging helper (not granted to anyone; the read functions call it as owner)
-- ---------------------------------------------------------------------------
create function support.log_access(
  p_scope text,
  p_reason text,
  p_subject_user_id uuid,
  p_subject_portfolio_id uuid,
  p_report_id bigint
) returns void
language plpgsql
set search_path = ''
as $$
begin
  if p_reason is null or char_length(btrim(p_reason)) < 10 or char_length(p_reason) > 500 then
    raise exception 'reason_required' using errcode = '22023';
  end if;
  if not exists (select 1 from support.maintainers m where m.login = session_user) then
    raise exception 'not_a_registered_maintainer' using errcode = '42501';
  end if;
  insert into public.support_access_log
    (accessed_by, subject_user_id, subject_portfolio_id, report_id, scope, reason)
  values
    (session_user::text, p_subject_user_id, p_subject_portfolio_id, p_report_id, p_scope, btrim(p_reason));
end;
$$;

-- ---------------------------------------------------------------------------
-- Read functions. Scope is fixed by the function, never by the caller, so the
-- log says what was actually read.
-- ---------------------------------------------------------------------------

-- Profile-level facts, household memberships, and counts. No holdings, amounts
-- or account names.
create function support.user_overview(p_user_id uuid, p_reason text) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform support.log_access('user_overview', p_reason, p_user_id, null, null);
  return jsonb_build_object(
    'user_id', p_user_id,
    'profile', (
      select jsonb_build_object(
        'display_name', p.display_name,
        'created_at', p.created_at,
        'terms_version', p.terms_version,
        'terms_accepted_at', p.terms_accepted_at,
        'announcements_opt_in', p.announcements_opt_in)
      from public.profiles p where p.user_id = p_user_id),
    'households', coalesce((
      select jsonb_agg(jsonb_build_object(
          'household_id', m.household_id,
          'name', h.name,
          'role', m.role,
          'joined_at', m.created_at,
          'members', (select count(*) from public.household_members m2 where m2.household_id = m.household_id),
          'portfolio_ids', coalesce((select jsonb_agg(po.id order by po.updated_at desc)
                                     from public.portfolios po where po.household_id = m.household_id), '[]'::jsonb))
        order by m.created_at)
      from public.household_members m
      join public.households h on h.id = m.household_id
      where m.user_id = p_user_id), '[]'::jsonb),
    'counts', jsonb_build_object(
      'brokerage_logins', (select count(*) from public.brokerage_logins b where b.user_id = p_user_id),
      'linked_accounts', (select count(*) from public.linked_accounts la where la.user_id = p_user_id),
      'holdings', (select count(*) from public.holdings ho
                   join public.linked_accounts la on la.id = ho.linked_account_id
                   where la.user_id = p_user_id),
      'sync_runs', (select count(*) from public.sync_runs s where s.user_id = p_user_id),
      'alert_checks', (select count(*) from public.alert_checks a where a.user_id = p_user_id),
      'support_reports', (select count(*) from public.support_reports r where r.user_id = p_user_id),
      'snaptrade_user', exists (select 1 from public.snaptrade_users su where su.user_id = p_user_id))
  );
end;
$$;

-- One portfolio's stored AppState and its metadata.
create function support.portfolio_state(p_portfolio_id uuid, p_reason text) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform support.log_access('portfolio_state', p_reason, null, p_portfolio_id, null);
  return (
    select jsonb_build_object(
      'portfolio_id', p.id,
      'household_id', p.household_id,
      'name', p.name,
      'schema_version', p.schema_version,
      'revision', p.revision,
      'updated_at', p.updated_at,
      'updated_by', p.updated_by,
      'state', p.state)
    from public.portfolios p where p.id = p_portfolio_id
  );
end;
$$;

-- One user's brokerage logins, linked accounts, assignments and holdings.
-- Security identifiers (ticker, FIGI, CUSIP, description, security_id) are
-- returned only when p_include_securities is true, and the scope says so.
create function support.linked_holdings(p_user_id uuid, p_reason text, p_include_securities boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sec boolean := coalesce(p_include_securities, false);
begin
  perform support.log_access(
    case when v_sec then 'linked_holdings_with_securities' else 'linked_holdings' end,
    p_reason, p_user_id, null, null);
  return jsonb_build_object(
    'user_id', p_user_id,
    'logins', coalesce((
      select jsonb_agg(jsonb_build_object(
          'login_id', b.id, 'institution', b.institution, 'status', b.status, 'created_at', b.created_at)
        order by b.created_at)
      from public.brokerage_logins b where b.user_id = p_user_id), '[]'::jsonb),
    'accounts', coalesce((
      select jsonb_agg(jsonb_build_object(
          'linked_account_id', la.id,
          'login_id', la.login_id,
          'institution', la.institution,
          'name', la.name,
          'account_type', la.account_type,
          'mask', la.mask,
          'last_synced_at', la.last_synced_at,
          'holdings_complete', la.holdings_complete,
          'assignments', coalesce((
            select jsonb_agg(jsonb_build_object(
                'household_id', aa.household_id, 'portfolio_id', aa.portfolio_id, 'account_id', aa.account_id))
            from public.account_assignments aa where aa.linked_account_id = la.id), '[]'::jsonb),
          'holdings', coalesce((
            select jsonb_agg(
                jsonb_build_object(
                  'kind', h.kind,
                  'cash', h.security_id like 'CASH:%',
                  'units', h.units,
                  'market_value', h.market_value,
                  'cost_basis', h.cost_basis,
                  'as_of', h.as_of)
                || case when v_sec then jsonb_build_object(
                     'security_id', h.security_id, 'ticker', h.ticker, 'figi', h.figi,
                     'cusip', h.cusip, 'description', h.description)
                   else '{}'::jsonb end
                order by h.market_value desc)
            from public.holdings h where h.linked_account_id = la.id), '[]'::jsonb))
        order by la.institution, la.id)
      from public.linked_accounts la where la.user_id = p_user_id), '[]'::jsonb)
  );
end;
$$;

-- Recent sync runs (IDs, codes, timings), household events the user caused,
-- removed logins, and alert-check status for one user.
create function support.sync_activity(p_user_id uuid, p_reason text, p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 20), 1), 200);
begin
  perform support.log_access('sync_activity', p_reason, p_user_id, null, null);
  return jsonb_build_object(
    'user_id', p_user_id,
    'sync_runs', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.started_at desc)
      from (select * from public.sync_runs s0 where s0.user_id = p_user_id
            order by s0.started_at desc limit v_limit) s), '[]'::jsonb),
    'household_events', coalesce((
      select jsonb_agg(to_jsonb(e) order by e.created_at desc)
      from (select e0.id, e0.household_id, e0.kind, e0.subject_id, e0.created_at
            from public.household_events e0 where e0.actor_id = p_user_id
            order by e0.created_at desc limit v_limit) e), '[]'::jsonb),
    'removed_logins', coalesce((
      select jsonb_agg(jsonb_build_object('login_id', r.login_id, 'removed_at', r.removed_at)
        order by r.removed_at desc)
      from public.removed_logins r where r.user_id = p_user_id), '[]'::jsonb),
    'alert_checks', coalesce((
      select jsonb_agg(jsonb_build_object(
          'portfolio_id', a.portfolio_id, 'schedule', a.schedule, 'enabled', a.enabled,
          'last_run_at', a.last_run_at, 'last_result', a.last_result)
        order by a.created_at)
      from public.alert_checks a where a.user_id = p_user_id), '[]'::jsonb)
  );
end;
$$;

-- One problem report (§5.9). The encrypted snapshot is not returned: only
-- whether one exists. Decrypting it is a separate, future logged path.
create function support.problem_report(p_report_id bigint, p_reason text) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select r.user_id from public.support_reports r where r.id = p_report_id);
begin
  perform support.log_access('problem_report', p_reason, v_user, null, p_report_id);
  return (
    select jsonb_build_object(
      'report_id', r.id,
      'user_id', r.user_id,
      'kind', r.kind,
      'status', r.status,
      'created_at', r.created_at,
      'closed_at', r.closed_at,
      'description', r.description,
      'diagnostics', r.diagnostics,
      'has_snapshot', r.portfolio_snapshot_enc is not null)
    from public.support_reports r where r.id = p_report_id
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants: drift_support executes the read functions; nobody else does.
-- ---------------------------------------------------------------------------
revoke all on all functions in schema support from public, anon, authenticated, service_role;
grant execute on function
  support.user_overview(uuid, text),
  support.portfolio_state(uuid, text),
  support.linked_holdings(uuid, text, boolean),
  support.sync_activity(uuid, text, integer),
  support.problem_report(bigint, text)
to drift_support;
