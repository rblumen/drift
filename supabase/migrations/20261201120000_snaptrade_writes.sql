-- M5 (#286): server writes for SnapTrade connections, as the linker.
-- Spec: docs/v1/spec-account-linking.md §4.2, §4.3, §6 (connect, sync,
-- connections), D7, D18.
--
-- brokerage_logins and linked_accounts are server-written (D7), but the M3
-- schema gave the server no way to write them with the caller's token: the
-- tables have no authenticated write grants, and D18 keeps the secret key off
-- these routes. These functions are that path. Like replace_holdings they are
-- called by api/v1/ with the user's token, so the caller is always the linker
-- (auth.uid(), never an argument) and can only touch their own rows.
--
--   upsert_brokerage_data(logins, accounts)  insert or update the caller's
--                                            logins and accounts (sync)
--   set_login_status(login_id, status)       ok | needs_reauth | error (sync)
--   delete_brokerage_login(login_id)         remove a login; cascades its
--                                            accounts, assignments, holdings
--
-- Errors follow 20261128120300_rpcs.sql: 'forbidden' (42501) for a row that
-- belongs to someone else or doesn't exist, 'invalid_rows' / 'invalid_status'
-- (22023) for bad input. Messages carry no user data.
-- Re-runnable: create or replace.

-- ---------------------------------------------------------------------------
-- upsert_brokerage_data
-- ---------------------------------------------------------------------------
-- p_logins:   [{ id, institution, status }]
-- p_accounts: [{ id, login_id, institution, name, account_type, mask, last_synced_at }]
-- Shapes match BrokerageLoginRow / LinkedAccountRow in
-- src/ingest/adapters/snaptrade.ts. Other keys are ignored.
--
-- * Every login and account must be new or already the caller's; one that
--   belongs to another user fails the whole call ('forbidden').
-- * An account's login must be the caller's, in this call or already stored.
-- * An account's last_synced_at is only ever moved by a non-null value: a sync
--   that couldn't read an account keeps its last good timestamp.
-- * Logins and accounts not in the payload are left alone (a partial sync
--   never removes anything; removal is delete_brokerage_login).
-- Returns {"logins": n, "accounts": n}, the rows written.
create or replace function public.upsert_brokerage_data(p_logins jsonb, p_accounts jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_logins integer;
  v_accounts integer;
begin
  if p_logins is null or jsonb_typeof(p_logins) <> 'array'
     or p_accounts is null or jsonb_typeof(p_accounts) <> 'array' then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_logins) as e(v) where jsonb_typeof(e.v) <> 'object')
     or exists (select 1 from jsonb_array_elements(p_accounts) as e(v) where jsonb_typeof(e.v) <> 'object') then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;

  -- Logins: required fields, known status, no repeated id.
  if exists (
    select 1
    from jsonb_to_recordset(p_logins) as r(id text, institution text, status text)
    where coalesce(r.id, '') = '' or coalesce(r.institution, '') = ''
       or r.status is null or r.status not in ('ok', 'needs_reauth', 'error')
  ) or (
    select count(*) <> count(distinct r.id)
    from jsonb_to_recordset(p_logins) as r(id text)
  ) then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;

  -- Accounts: required fields, no repeated id.
  if exists (
    select 1
    from jsonb_to_recordset(p_accounts) as r(id text, login_id text, institution text)
    where coalesce(r.id, '') = '' or coalesce(r.login_id, '') = '' or coalesce(r.institution, '') = ''
  ) or (
    select count(*) <> count(distinct r.id)
    from jsonb_to_recordset(p_accounts) as r(id text)
  ) then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;

  -- Nobody else's rows, and every account under one of the caller's logins.
  if exists (
    select 1
    from jsonb_to_recordset(p_logins) as r(id text)
    join public.brokerage_logins bl on bl.id = r.id
    where bl.user_id <> v_uid
  ) or exists (
    select 1
    from jsonb_to_recordset(p_accounts) as r(id text)
    join public.linked_accounts la on la.id = r.id
    where la.user_id <> v_uid
  ) or exists (
    select 1
    from jsonb_to_recordset(p_accounts) as r(login_id text)
    where not exists (
      select 1 from jsonb_to_recordset(p_logins) as l(id text) where l.id = r.login_id
    )
    and not exists (
      select 1 from public.brokerage_logins bl where bl.id = r.login_id and bl.user_id = v_uid
    )
  ) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  insert into public.brokerage_logins as bl (id, user_id, institution, status)
  select r.id, v_uid, r.institution, r.status
  from jsonb_to_recordset(p_logins) as r(id text, institution text, status text)
  on conflict (id) do update
    set institution = excluded.institution,
        status = excluded.status
    where bl.user_id = v_uid;
  get diagnostics v_logins = row_count;

  insert into public.linked_accounts as la
    (id, login_id, user_id, institution, name, account_type, mask, last_synced_at)
  select r.id, r.login_id, v_uid, r.institution, r.name, r.account_type, r.mask, r.last_synced_at
  from jsonb_to_recordset(p_accounts) as r(
    id text, login_id text, institution text, name text, account_type text, mask text,
    last_synced_at timestamptz
  )
  on conflict (id) do update
    set login_id = excluded.login_id,
        institution = excluded.institution,
        name = excluded.name,
        account_type = excluded.account_type,
        mask = excluded.mask,
        last_synced_at = coalesce(excluded.last_synced_at, la.last_synced_at)
    where la.user_id = v_uid;
  get diagnostics v_accounts = row_count;

  return jsonb_build_object('logins', v_logins, 'accounts', v_accounts);
end;
$$;

-- ---------------------------------------------------------------------------
-- set_login_status
-- ---------------------------------------------------------------------------
create or replace function public.set_login_status(p_login_id text, p_status text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
begin
  if p_status is null or p_status not in ('ok', 'needs_reauth', 'error') then
    raise exception 'invalid_status' using errcode = '22023';
  end if;
  update public.brokerage_logins
  set status = p_status
  where id = p_login_id and user_id = v_uid;
  if not found then
    raise exception 'forbidden' using errcode = '42501';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- delete_brokerage_login
-- ---------------------------------------------------------------------------
-- Removes one of the caller's logins. The foreign keys cascade to its
-- linked_accounts, and from there to account_assignments, account_duplicates
-- and holdings. Idempotent: returns false when there was nothing of the
-- caller's to delete (also for another user's login, so IDs can't be probed).
-- The route removes the connection at SnapTrade first (spec §6).
create or replace function public.delete_brokerage_login(p_login_id text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
begin
  delete from public.brokerage_logins
  where id = p_login_id and user_id = v_uid;
  return found;
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants (20261128120400_grants.sql starts every function from zero)
-- ---------------------------------------------------------------------------
revoke all on function
  public.upsert_brokerage_data(jsonb, jsonb),
  public.set_login_status(text, text),
  public.delete_brokerage_login(text)
from public, anon, authenticated, service_role;

grant execute on function
  public.upsert_brokerage_data(jsonb, jsonb),
  public.set_login_status(text, text),
  public.delete_brokerage_login(text)
to authenticated;
