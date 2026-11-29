-- M3 database foundation, part 5: explicit grants.
-- Spec: docs/v1/spec-account-linking.md §4, D7, D18; §8 "Household isolation".
--
-- Both hosted projects have "automatically grant API access to new tables"
-- off, so nothing is reachable through the Data API unless granted here. This
-- migration first revokes everything (so a local stack, or any default
-- privileges, can't make tests pass by accident), then grants exactly:
--
--   anon           execute on health_ping. Nothing else.
--   authenticated  select on the RLS-protected tables users read; a few column
--                  grants the spec allows directly (own profile, own alert
--                  settings); execute on the user RPCs. No table writes
--                  otherwise: those go through the RPCs (D7).
--   service_role   the secret key (D18): tables it needs, plus the rate-limit
--                  RPCs. Append-only tables get no update or delete.
--
-- supabase/tests/01_schema_and_grants.sql asserts this exact set.

-- ---------------------------------------------------------------------------
-- Start from zero
-- ---------------------------------------------------------------------------
revoke all on all tables in schema public from public, anon, authenticated, service_role;
revoke all on all sequences in schema public from public, anon, authenticated, service_role;
revoke all on all functions in schema public from public, anon, authenticated, service_role;
revoke all on all functions in schema private from public, anon, authenticated, service_role;

grant usage on schema public to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- authenticated: reads (RLS decides which rows)
-- ---------------------------------------------------------------------------
grant select on
  public.households,
  public.household_members,
  public.profiles,
  public.household_people,
  public.household_events,
  public.portfolios,
  public.brokerage_logins,
  public.linked_accounts,
  public.account_assignments,
  public.account_duplicates,
  public.holdings,
  public.sync_runs,
  public.portfolio_snapshots,
  public.alert_checks,
  public.referral_codes
to authenticated;

-- Own profile (RLS: own row). terms_accepted_at is stamped by a trigger.
grant update (display_name, announcements_opt_in, terms_version) on public.profiles to authenticated;

-- Own alert settings (RLS: own rows, portfolio in your household). The cron
-- owns episodes and last_*; user_id defaults to auth.uid().
grant insert (portfolio_id, schedule, day, rule, window_days, min_days, class_overrides, enabled)
  on public.alert_checks to authenticated;
grant update (schedule, day, rule, window_days, min_days, class_overrides, enabled)
  on public.alert_checks to authenticated;
grant delete on public.alert_checks to authenticated;

-- ---------------------------------------------------------------------------
-- service_role (secret key; bypasses RLS)
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on all tables in schema public to service_role;
-- Append-only audit logs.
revoke update, delete on public.household_events, public.support_access_log from service_role;
grant usage, select on all sequences in schema public to service_role;

-- ---------------------------------------------------------------------------
-- Functions
-- ---------------------------------------------------------------------------

-- Used inside RLS policies, which run as the querying role.
grant execute on function
  private.household_role(uuid),
  private.visible_linked_account_ids(),
  private.visible_login_ids()
to authenticated;

-- User RPCs (each checks auth.uid() and the household role itself).
grant execute on function
  public.create_household(text),
  public.rename_household(uuid, text),
  public.add_person(uuid, text, uuid),
  public.rename_person(uuid, text),
  public.remove_person(uuid),
  public.create_portfolio(uuid, text, jsonb),
  public.rename_portfolio(uuid, text),
  public.delete_portfolio(uuid),
  public.save_portfolio(uuid, bigint, jsonb, jsonb),
  public.assign_account(text, uuid, uuid[]),
  public.unassign_account(text, uuid),
  public.move_account(text, uuid),
  public.map_account(text, uuid, text),
  public.set_account_owners(text, uuid, uuid[]),
  public.replace_holdings(text, jsonb, timestamptz),
  public.begin_sync(text, uuid),
  public.finish_sync(bigint, text, integer, integer, text)
to authenticated;

-- Keep-alive ping: the cron calls it with the publishable key.
grant execute on function public.health_ping() to anon, authenticated, service_role;

-- Secret key only.
grant execute on function
  public.check_rate_limit(text, integer, integer),
  public.prune_rate_limits(interval)
to service_role;
