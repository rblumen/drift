-- M5 (#286): what a sync couldn't store, and no going backwards.
-- Spec: docs/v1/spec-account-linking.md §4.2, §4.3, §6.
--
-- * linked_accounts.holdings_complete: false when the account holds something
--   Drift doesn't support (options, crypto, short positions, margin debt, other
--   currencies) or SnapTrade reports it closed, so its stored holdings are not the
--   whole picture. Written by the server with the holdings.
-- * replace_holdings takes p_complete, and ignores data older than what is stored:
--   a sync that outlived its lease can't overwrite a newer one.

alter table public.linked_accounts add column holdings_complete boolean not null default true;

drop function public.replace_holdings(uuid, text, jsonb, timestamptz);

-- As before: deletes the account's holdings, inserts the new set and stamps the
-- account, in one transaction; any bad row leaves everything as it was. Returns
-- the number of rows stored, or null when p_as_of is older than last_synced_at
-- and nothing was changed. p_as_of may not be more than a day ahead: a stamp in
-- the future would block every later sync.
create function public.replace_holdings(
  p_user_id uuid, p_linked_account_id text, p_rows jsonb, p_as_of timestamptz,
  p_complete boolean default true)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_last timestamptz;
  v_count integer;
begin
  -- Lock the account row so two replaces of one account run one after the other.
  select la.last_synced_at into v_last from public.linked_accounts la
  where la.id = p_linked_account_id and la.user_id = p_user_id
  for update;
  if not found then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_as_of is null or not isfinite(p_as_of) or p_as_of > now() + interval '1 day' then
    raise exception 'invalid_as_of' using errcode = '22023';
  end if;
  if coalesce(jsonb_typeof(p_rows), '') <> 'array' or p_complete is null then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_rows) as e(v) where jsonb_typeof(e.v) <> 'object') then
    raise exception 'invalid_rows' using errcode = '22023';
  end if;
  if v_last is not null and p_as_of < v_last then
    return null;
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

  update public.linked_accounts
  set last_synced_at = p_as_of, holdings_complete = p_complete
  where id = p_linked_account_id;
  return v_count;
end;
$$;

revoke all on function public.replace_holdings(uuid, text, jsonb, timestamptz, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.replace_holdings(uuid, text, jsonb, timestamptz, boolean) to service_role;
