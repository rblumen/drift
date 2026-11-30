-- M4: Realtime for portfolios (spec-account-linking §5.4; #272).
--
-- The app subscribes to its selected portfolio's row (postgres_changes,
-- UPDATE, filter id=eq.<id>) so another device's save shows up without a
-- reload. The client uses the event only as a hint and re-reads the row
-- through the Data API.
--
-- Who receives an event: Realtime evaluates the table's RLS SELECT policy as
-- each subscriber (role authenticated plus their JWT claims), so only members
-- of the portfolio's household get it (portfolios_select_member). No new
-- grants or policies are needed; supabase/tests/03_realtime.sql checks both.
--
-- Only portfolios is published. Brokerage data (holdings, linked_accounts, …)
-- is deliberately not, and the test fails if anything else in public is added.
--
-- Idempotent: hosted projects create the supabase_realtime publication (with
-- no tables) when the project is made, and the local image does too, but
-- neither is guaranteed to stay that way, so create it only if missing and add
-- the table only if it isn't already a member. REPLICA IDENTITY stays DEFAULT:
-- UPDATE events carry the full new row, and the app doesn't use the old one.

do $$
begin
  if not exists (select 1 from pg_catalog.pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;

  if not exists (
    select 1 from pg_catalog.pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'portfolios'
  ) then
    alter publication supabase_realtime add table public.portfolios;
  end if;
end
$$;
