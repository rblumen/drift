-- Problem reports (spec-account-linking §5.9; feedback reuses it, §5.12).
--
-- POST /api/v1/support/reports stores a report by calling this function as the
-- user (D18: the server acts as the caller). support_reports stays server-only:
-- RLS on, no policies, no user grants. The function takes the reporter from
-- auth.uid() (private.require_uid, which also enforces MFA and a live session),
-- never from an argument. The route encrypts the optional portfolio snapshot
-- with the D10 keyring before calling; the database never sees it in the clear.
--
-- Additive only: a new function. Until this is applied the route answers
-- 503 db_unavailable and stores nothing.
--
-- migration-safety: allow revoke: the revoke applies only to the function created here, which no deployed code calls yet.

create function public.submit_support_report(
  p_kind text,
  p_description text,
  p_diagnostics jsonb,
  p_snapshot_enc text
) returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_id bigint;
begin
  if p_kind is null or p_kind not in ('problem', 'feedback') then
    raise exception 'invalid_kind' using errcode = '22023';
  end if;
  if p_description is not null and char_length(p_description) > 4000 then
    raise exception 'description_too_long' using errcode = '22023';
  end if;
  if p_diagnostics is not null
     and (jsonb_typeof(p_diagnostics) <> 'object' or pg_column_size(p_diagnostics) > 65536) then
    raise exception 'invalid_diagnostics' using errcode = '22023';
  end if;
  if p_snapshot_enc is not null and char_length(p_snapshot_enc) > 2097152 then
    raise exception 'snapshot_too_large' using errcode = '22023';
  end if;

  insert into public.support_reports (user_id, kind, description, diagnostics, portfolio_snapshot_enc)
  values (v_uid, p_kind, nullif(btrim(p_description), ''), p_diagnostics, p_snapshot_enc)
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.submit_support_report(text, text, jsonb, text) from public, anon, authenticated, service_role;
grant execute on function public.submit_support_report(text, text, jsonb, text) to authenticated;
