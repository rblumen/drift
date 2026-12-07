-- Accepting a household invite in the database (spec-households R2;
-- spec-account-linking §5.1, POST /invites/accept).
--
-- household_invites is server-only, and nothing enforced its rules: single
-- use, expiry, revocation and the invitee's email were left to API code. The
-- endpoint still owns the request (token in the body, admitting a new user to
-- the beta, emails), but it now calls public.accept_invite with the caller's
-- token, and the database decides:
--
--   * one conditional UPDATE marks the invite accepted only if it is pending,
--     unexpired, unrevoked, addressed to the caller's email, and the caller
--     isn't already a member; two accepts of one token can't both succeed;
--   * the caller's email is read from auth.users and must be confirmed
--     (email_confirmed_at), so an unverified address can't claim an invite;
--     JWT email claims can be stale and are not used;
--   * the membership (with the invite's role and inviter), a person for owner
--     labels, and a 'member_joined' event are written in the same transaction;
--   * every failure raises the same 'invite_invalid' (22023), so a caller
--     can't tell a wrong token from an expired, revoked, used or
--     someone-else's invite.
--
-- p_token_hash is the hex SHA-256 the API computes from the token, the same
-- value stored at creation; the token itself never reaches the database.
--
-- Lock order: household row first, then the invite row, the same as the
-- membership triggers (20261207120000), so an accept and a last member
-- leaving serialize instead of deadlocking, and an accept can't add a member
-- to a household that is being deleted.

-- ---------------------------------------------------------------------------
-- At most one pending invite per household and email
-- ---------------------------------------------------------------------------
-- Any older duplicates are revoked first (the newest stays pending), so the
-- index can be built whatever rows exist. An expired invite still counts as
-- pending here (an index predicate can't use now()): the invite API revokes
-- the old one before issuing a new invite to the same address.
update public.household_invites i
set revoked_at = now()
where i.accepted_at is null
  and i.revoked_at is null
  and exists (
    select 1 from public.household_invites n
    where n.household_id = i.household_id
      and lower(n.email::text) = lower(i.email::text)
      and n.accepted_at is null
      and n.revoked_at is null
      and (n.created_at, n.id) > (i.created_at, i.id)
  );

create unique index household_invites_pending_email_idx
  on public.household_invites (household_id, email)
  where accepted_at is null and revoked_at is null;

-- ---------------------------------------------------------------------------
-- accept_invite: returns the household joined
-- ---------------------------------------------------------------------------
create function public.accept_invite(p_token_hash text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := private.require_uid();
  v_email text;
  v_household_id uuid;
  v_invite public.household_invites%rowtype;
  v_display_name text;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'invite_invalid' using errcode = '22023';
  end if;

  select u.email::text into v_email
  from auth.users u
  where u.id = v_uid and u.email_confirmed_at is not null;

  select i.household_id into v_household_id
  from public.household_invites i
  where i.token_hash = p_token_hash;

  if v_email is null or v_household_id is null then
    raise exception 'invite_invalid' using errcode = '22023';
  end if;

  perform 1 from public.households h where h.id = v_household_id for update;
  if not found then
    raise exception 'invite_invalid' using errcode = '22023';
  end if;

  update public.household_invites i
  set accepted_at = now()
  where i.token_hash = p_token_hash
    and i.household_id = v_household_id
    and i.accepted_at is null
    and i.revoked_at is null
    and i.expires_at > now()
    and lower(i.email::text) = lower(v_email)
    and not exists (
      select 1 from public.household_members m
      where m.household_id = i.household_id and m.user_id = v_uid
    )
  returning i.* into v_invite;
  if not found then
    raise exception 'invite_invalid' using errcode = '22023';
  end if;

  select p.display_name into v_display_name from public.profiles p where p.user_id = v_uid;
  v_display_name := coalesce(v_display_name, 'Drift user');

  insert into public.household_members (household_id, user_id, role, display_name, invited_by)
  values (v_invite.household_id, v_uid, v_invite.role, v_display_name, v_invite.invited_by);

  if not exists (
    select 1 from public.household_people hp
    where hp.household_id = v_invite.household_id and hp.user_id = v_uid
  ) then
    insert into public.household_people (household_id, name, user_id)
    values (v_invite.household_id, v_display_name, v_uid);
  end if;

  perform private.log_event(v_invite.household_id, v_uid, 'member_joined', v_uid::text);
  return v_invite.household_id;
end;
$$;

revoke all on function public.accept_invite(text) from public, anon, authenticated, service_role;
grant execute on function public.accept_invite(text) to authenticated;
