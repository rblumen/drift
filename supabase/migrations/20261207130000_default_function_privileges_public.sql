-- Functions the postgres role creates from here on are not executable by PUBLIC
-- (security audit S8; issue #309).
--
-- Postgres grants EXECUTE on every new function to PUBLIC, and anon and
-- authenticated inherit from PUBLIC. The default-privilege revokes in
-- 20261128120000_households.sql name anon, authenticated and service_role but
-- not PUBLIC, so a function whose migration forgot an explicit revoke would be
-- callable through the Data API. Every migration so far revokes explicitly;
-- this makes that the default instead of a thing to remember.
--
-- Not schema-scoped on purpose: PUBLIC's default applies to every schema, so
-- this covers public, private, support and any later one. Only functions
-- created after this runs are affected; existing grants are unchanged. A new
-- function that a role needs to call must be granted explicitly, as the
-- migrations already do.
alter default privileges for role postgres
  revoke execute on functions from public;
