-- Two more logged maintainer reads (spec-account-linking D22, §4.2
-- `support_access_log`, §8 "Cost hygiene"; runbook "Maintainer access").
-- Same contract as 20261207121200_maintainer_access.sql: each function writes
-- its support_access_log row in the same call that returns the data, refuses
-- unregistered logins, needs a reason, and is executable by drift_support only.
--
-- support.problem_report_snapshot: the encrypted portfolio snapshot of one
-- problem report (§5.9), still encrypted. The admin script decrypts it locally
-- with TOKEN_ENC_KEYS from the password manager; the database never sees the
-- key. Its own scope, so the log tells a snapshot read from a report read.
--
-- support.snaptrade_inactive_users: Commercial-mode SnapTrade users (M9) with no
-- activity for p_days or more, for the cost-hygiene report. IDs and dates only.
-- In Personal-key mode the table is empty.
--
-- Additive only: two new functions.
--
-- migration-safety: allow revoke: the revokes apply only to the two functions created here, which no deployed code calls.

create function support.problem_report_snapshot(p_report_id bigint, p_reason text) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select r.user_id from public.support_reports r where r.id = p_report_id);
begin
  perform support.log_access('problem_report_snapshot', p_reason, v_user, null, p_report_id);
  return (
    select jsonb_build_object(
      'report_id', r.id,
      'user_id', r.user_id,
      'snapshot_enc', r.portfolio_snapshot_enc)
    from public.support_reports r where r.id = p_report_id
  );
end;
$$;

create function support.snaptrade_inactive_users(p_days integer, p_reason text) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_days integer := greatest(coalesce(p_days, 60), 1);
begin
  perform support.log_access('snaptrade_inactive_users', p_reason, null, null, null);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
        'user_id', su.user_id,
        'snaptrade_user_id', su.snaptrade_user_id,
        'created_at', su.created_at,
        'last_active_at', su.last_active_at)
      order by coalesce(su.last_active_at, su.created_at))
    from public.snaptrade_users su
    where coalesce(su.last_active_at, su.created_at) < now() - make_interval(days => v_days)
  ), '[]'::jsonb);
end;
$$;

revoke all on function
  support.problem_report_snapshot(bigint, text),
  support.snaptrade_inactive_users(integer, text)
from public, anon, authenticated, service_role;
grant execute on function
  support.problem_report_snapshot(bigint, text),
  support.snaptrade_inactive_users(integer, text)
to drift_support;
