-- Seed rows for the judge-reader-role migration test. The schema, the hosted roles and
-- default privileges come from the migrations before it and _lib/supabase-platform.sql
-- (pg-harness.sh), so a revoke that only covers PUBLIC fails here as it would
-- there (README trap 5).

\ir ../users-tier-derivation/fixture.sql

-- On top of the users-tier-derivation seed's growth-org (...0a, 'growth'), free-org (...0b,
-- 'free') and enterprise-org (...0c, 'enterprise'):
--   ...0d  shouted-org  'GROWTH', active     the mapping is case-insensitive
--   ...0e  legacy-org   'legacy-pro', active an unknown plan reads starter
-- A billing status other than inactive needs a Stripe customer (20260731030000).
update public.organizations set billing_status = 'active', stripe_customer_id = 'cus_' || slug
  where slug in ('growth-org', 'free-org');
update public.organizations set billing_status = 'past_due', stripe_customer_id = 'cus_' || slug
  where slug = 'enterprise-org';
insert into public.organizations (id, slug, name, current_plan, billing_status, stripe_customer_id) values
  ('00000000-0000-0000-0000-00000000000d', 'shouted-org', 'Shouted', 'GROWTH', 'active', 'cus_shouted'),
  ('00000000-0000-0000-0000-00000000000e', 'legacy-org', 'Legacy', 'legacy-pro', 'active', 'cus_legacy');
