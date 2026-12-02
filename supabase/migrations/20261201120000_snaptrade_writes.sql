-- M5 (#286): server-only writes of synced brokerage data.
-- Spec: docs/v1/spec-account-linking.md §4.2, §4.3, §6, D7, D18.
--
-- brokerage_logins, linked_accounts and holdings are written by the server only
-- (D7). Signed-in users read their rows under RLS and can't write them, so
-- nobody can make up an account or claim another user's connection ID.
--
-- The write functions below are executable by service_role alone. api/ calls
-- them from one file (api/_lib/brokerageWriter.ts), with p_user_id taken from
-- the caller's verified token. The secret key bypasses RLS, so each function
-- checks ownership itself and touches only p_user_id's rows.
--
--   require_session()           authenticated: the caller's ID, MFA satisfied
--   upsert_brokerage_data(...)  insert or update a user's logins and accounts
--   replace_holdings(...)       replaces the M3 version (which used the user's token)
--   delete_brokerage_login(...) remove a login
--
-- Errors: 'forbidden' (42501) for a row that isn't p_user_id's, 'invalid_rows'
-- / 'invalid_as_of' (22023) for bad input. Messages carry no user data.

-- ---------------------------------------------------------------------------
-- require_session: the MFA check for routes that act outside the database
-- ---------------------------------------------------------------------------
-- A valid access token isn't enough for a user with a verified MFA factor: the
-- session must be aal2 (20261130120000_require_aal2.sql). Table policies and
-- RPCs enforce that, but calls to SnapTrade never reach them, so linking routes
-- call this first.
create function public.require_session()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  return private.require_uid();
end;
$$;

-- ---------------------------------------------------------------------------
-- removed_logins: connections the user removed (server-only)
-- ---------------------------------------------------------------------------
-- SnapTrade deletes asynchronously, so a sync can still see a connection the
-- user just removed. upsert_brokerage_data skips these IDs while SnapTrade still
-- lists them, and drops the record once it doesn't. SnapTrade de-dupes: linking
-- the same brokerage again before its deletion finishes returns the old ID, which
-- stays skipped (and is reported) until the removal settles.
create table public.removed_logins (
  user_id uuid not null references auth.users (id) on delete cascade,
  login_id text not null,
  removed_at timestamptz not null default now(),
  primary key (user_id, login_id)
);
alter table public.removed_logins enable row level security;
revoke all on public.removed_logins from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.removed_logins to service_role;

-- One brokerage write per user at a time, so a removal and a sync can't
-- interleave.
create function private.lock_brokerage(p_user_id uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('drift.brokerage:' || p_user_id::text, 0));
end;
$$;

-- ---------------------------------------------------------------------------
-- upsert_brokerage_data
-- ---------------------------------------------------------------------------
-- p_logins:   [{ id, institution, status }]
-- p_accounts: [{ id, login_id, institution, name, account_type, mask }]
-- Other keys are ignored. last_synced_at is replace_holdings' to set, so it
-- never claims holdings that weren't written.
--
-- * A login or account belonging to another user fails the call ('forbidden').
-- * An account's login must be the user's, in this call or already stored.
-- * Removed logins, and their accounts, are skipped.
-- * Rows not in the payload keep their data.
-- * p_listed_at: p_logins is every connection SnapTrade listed at that time (null:
--   not a complete list). Then removals SnapTrade no longer lists are settled, and
--   stored logins it no longer lists become 'error' (kept, never deleted). Both
--   ignore rows newer than 5 minutes before the list (clock skew, changes during
--   the sync), and an empty list settles no removals.
-- Returns what was written, and what needs attention:
--   {"login_ids": [...], "account_ids": [...], "missing": n,
--    "removing": [...], "overdue": [...]}
-- removing: removed logins SnapTrade still lists. overdue: those removed over a
-- day ago, whose deletion the server should request again.
create function public.upsert_brokerage_data(
  p_user_id uuid, p_logins jsonb, p_accounts jsonb, p_listed_at timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_login_ids jsonb;
  v_expected integer;
  v_ids jsonb;
  v_missing integer := 0;
  v_removing jsonb;
  v_overdue jsonb;
  v_before timestamptz := p_listed_at - interval '5 minutes';
begin
  if p_user_id is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if coalesce(jsonb_typeof(p_logins), '') <> 'array' or coalesce(jsonb_typeof(p_accounts), '') <> 'array' then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;
  if p_listed_at is not null and not isfinite(p_listed_at) then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;
  if jsonb_array_length(p_logins) > 200 or jsonb_array_length(p_accounts) > 1000
     or exists (select 1 from jsonb_array_elements(p_logins) as e(v) where jsonb_typeof(e.v) <> 'object')
     or exists (select 1 from jsonb_array_elements(p_accounts) as e(v) where jsonb_typeof(e.v) <> 'object') then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;

  if exists (
    select 1 from jsonb_to_recordset(p_logins) as r(id text, institution text, status text)
    where coalesce(r.id, '') = '' or length(r.id) > 128 or coalesce(r.institution, '') = ''
       or r.status is null or r.status not in ('ok', 'needs_reauth', 'error')
  ) or (
    select count(*) <> count(distinct r.id) from jsonb_to_recordset(p_logins) as r(id text)
  ) or exists (
    select 1 from jsonb_to_recordset(p_accounts) as r(id text, login_id text, institution text, mask text)
    where coalesce(r.id, '') = '' or length(r.id) > 128 or coalesce(r.login_id, '') = ''
       or coalesce(r.institution, '') = '' or length(r.mask) > 4
  ) or (
    select count(*) <> count(distinct r.id) from jsonb_to_recordset(p_accounts) as r(id text)
  ) then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;

  perform private.lock_brokerage(p_user_id);

  if exists (
    select 1 from jsonb_to_recordset(p_logins) as r(id text)
    join public.brokerage_logins bl on bl.id = r.id where bl.user_id <> p_user_id
  ) or exists (
    select 1 from jsonb_to_recordset(p_accounts) as r(id text)
    join public.linked_accounts la on la.id = r.id where la.user_id <> p_user_id
  ) or exists (
    select 1 from jsonb_to_recordset(p_accounts) as r(login_id text)
    where not exists (
      select 1 from jsonb_to_recordset(p_logins) as l(id text) where l.id = r.login_id)
    and not exists (
      select 1 from public.brokerage_logins bl where bl.id = r.login_id and bl.user_id = p_user_id)
    and not exists (
      select 1 from public.removed_logins rl where rl.login_id = r.login_id and rl.user_id = p_user_id)
  ) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  if v_before is not null then
    if jsonb_array_length(p_logins) > 0 then
      delete from public.removed_logins rl
      where rl.user_id = p_user_id and rl.removed_at < v_before
        and not exists (select 1 from jsonb_to_recordset(p_logins) as l(id text) where l.id = rl.login_id);
    end if;
    update public.brokerage_logins bl set status = 'error'
    where bl.user_id = p_user_id and bl.created_at < v_before
      and not exists (select 1 from jsonb_to_recordset(p_logins) as l(id text) where l.id = bl.id);
    get diagnostics v_missing = row_count;
  end if;

  with written as (
    insert into public.brokerage_logins as bl (id, user_id, institution, status)
    select r.id, p_user_id, left(r.institution, 200), r.status
    from jsonb_to_recordset(p_logins) as r(id text, institution text, status text)
    where not exists (
      select 1 from public.removed_logins rl where rl.user_id = p_user_id and rl.login_id = r.id)
    on conflict (id) do update
      set institution = excluded.institution, status = excluded.status
      where bl.user_id = p_user_id
    returning bl.id
  )
  select coalesce(jsonb_agg(w.id order by w.id), '[]'::jsonb) into v_login_ids from written w;

  -- A row another user's sync stored after the check above is skipped by the
  -- conflict clause: fail the call rather than report success.
  select count(*) into v_expected
  from jsonb_to_recordset(p_logins) as r(id text)
  where not exists (
    select 1 from public.removed_logins rl where rl.user_id = p_user_id and rl.login_id = r.id);
  if jsonb_array_length(v_login_ids) <> v_expected then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  with written as (
    insert into public.linked_accounts as la
      (id, login_id, user_id, institution, name, account_type, mask)
    select r.id, r.login_id, p_user_id, left(r.institution, 200), left(r.name, 200),
           left(r.account_type, 100), r.mask
    from jsonb_to_recordset(p_accounts) as r(
      id text, login_id text, institution text, name text, account_type text, mask text)
    where not exists (
      select 1 from public.removed_logins rl where rl.user_id = p_user_id and rl.login_id = r.login_id)
    on conflict (id) do update
      set login_id = excluded.login_id, institution = excluded.institution, name = excluded.name,
          account_type = excluded.account_type, mask = excluded.mask
      where la.user_id = p_user_id
    returning la.id
  )
  select coalesce(jsonb_agg(w.id order by w.id), '[]'::jsonb) into v_ids from written w;

  select count(*) into v_expected
  from jsonb_to_recordset(p_accounts) as r(login_id text)
  where not exists (
    select 1 from public.removed_logins rl where rl.user_id = p_user_id and rl.login_id = r.login_id);
  if jsonb_array_length(v_ids) <> v_expected then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(rl.login_id order by rl.login_id), '[]'::jsonb),
         coalesce(jsonb_agg(rl.login_id order by rl.login_id)
           filter (where rl.removed_at < now() - interval '1 day'), '[]'::jsonb)
  into v_removing, v_overdue
  from public.removed_logins rl
  where rl.user_id = p_user_id
    and exists (select 1 from jsonb_to_recordset(p_logins) as l(id text) where l.id = rl.login_id);

  return jsonb_build_object(
    'login_ids', v_login_ids, 'account_ids', v_ids, 'missing', v_missing,
    'removing', v_removing, 'overdue', v_overdue);
end;
$$;

-- ---------------------------------------------------------------------------
-- replace_holdings: server-only, and sets last_synced_at with the holdings
-- ---------------------------------------------------------------------------
drop function public.replace_holdings(text, jsonb, timestamptz);

-- Deletes the account's holdings, inserts the new set and stamps the account's
-- last_synced_at, all in one transaction: any bad row leaves everything as it
-- was. Keys other than the holdings columns (e.g. a price) are ignored; price
-- is never stored. Returns the number of rows stored.
create function public.replace_holdings(
  p_user_id uuid, p_linked_account_id text, p_rows jsonb, p_as_of timestamptz)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  -- Lock the account row so two replaces of one account run one after the other.
  perform 1 from public.linked_accounts la
  where la.id = p_linked_account_id and la.user_id = p_user_id
  for update;
  if not found then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_as_of is null or not isfinite(p_as_of) then
    raise exception 'invalid_as_of' using errcode = '22023';
  end if;
  if coalesce(jsonb_typeof(p_rows), '') <> 'array' then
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

  update public.linked_accounts set last_synced_at = p_as_of where id = p_linked_account_id;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------------
-- delete_brokerage_login
-- ---------------------------------------------------------------------------
-- Records the removal, then deletes the user's login; foreign keys cascade to
-- its accounts, assignments, duplicates and holdings. Idempotent. Returns true
-- when a row was deleted; another user's login is never touched.
create function public.delete_brokerage_login(p_user_id uuid, p_login_id text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_user_id is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if coalesce(p_login_id, '') = '' or length(p_login_id) > 128 then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;
  perform private.lock_brokerage(p_user_id);
  insert into public.removed_logins (user_id, login_id) values (p_user_id, p_login_id)
  on conflict do nothing;
  delete from public.brokerage_logins where id = p_login_id and user_id = p_user_id;
  return found;
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on function
  public.require_session(),
  public.upsert_brokerage_data(uuid, jsonb, jsonb, timestamptz),
  public.replace_holdings(uuid, text, jsonb, timestamptz),
  public.delete_brokerage_login(uuid, text),
  private.lock_brokerage(uuid)
from public, anon, authenticated, service_role;

grant execute on function public.require_session() to authenticated;
grant execute on function
  public.upsert_brokerage_data(uuid, jsonb, jsonb, timestamptz),
  public.replace_holdings(uuid, text, jsonb, timestamptz),
  public.delete_brokerage_login(uuid, text)
to service_role;
