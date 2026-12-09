-- Fixture for the judge-reader-role migration test.
--
-- Starts from the users-tier-derivation slice and its migration, which give organizations,
-- users, the api_key_tier enum and plan_to_api_key_tier. Adds billing_status, the four
-- roles hosted Supabase holds, and the hosted default privileges, so a revoke that only
-- covers PUBLIC fails here as it would there (README trap 5).

\ir ../users-tier-derivation/fixture.sql
\ir ../../migrations/20260927000000_derive_users_tier_from_default_org.sql

alter table public.organizations
  add column billing_status text not null default 'inactive';

create role anon;
create role authenticated;
create role service_role bypassrls;
create role authenticator noinherit;

-- Hosted Supabase grants the API roles every table in public; the function's revoke must
-- not depend on judge_reader being absent from these.
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to anon, authenticated, service_role;

-- Hosted default privileges: every function the owner creates in public is EXECUTE-granted
-- to the three API roles explicitly, on top of PostgreSQL's grant to PUBLIC.
alter default privileges for role pgtest in schema public
  grant execute on functions to anon, authenticated, service_role;

-- Seed, on top of the base fixture's growth-org (...0a, 'growth'), free-org (...0b,
-- 'free') and enterprise-org (...0c, 'enterprise'):
--   ...0d  shouted-org  'GROWTH', active     the mapping is case-insensitive
--   ...0e  legacy-org   'legacy-pro', active an unknown plan reads starter
update public.organizations set billing_status = 'active' where slug in ('growth-org', 'free-org');
update public.organizations set billing_status = 'past_due' where slug = 'enterprise-org';
insert into public.organizations (id, slug, current_plan, billing_status) values
  ('00000000-0000-0000-0000-00000000000d', 'shouted-org', 'GROWTH', 'active'),
  ('00000000-0000-0000-0000-00000000000e', 'legacy-org', 'legacy-pro', 'active');
