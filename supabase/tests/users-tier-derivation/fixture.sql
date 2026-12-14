-- Seed rows for the users-tier-derivation migration test (UA04). The schema comes from the
-- migrations before it (pg-harness.sh). Rows are seeded BEFORE the migration runs
-- so its backfill is exercised on pre-existing drift.

insert into public.organizations (id, slug, name, current_plan) values
  ('00000000-0000-0000-0000-00000000000a', 'growth-org',     'Growth',     'growth'),
  ('00000000-0000-0000-0000-00000000000b', 'free-org',       'Free',       'free'),
  ('00000000-0000-0000-0000-00000000000c', 'enterprise-org', 'Enterprise', 'enterprise');

-- The UA04 shape: a growth org whose owner still reads starter.
insert into public.users (id, auth0_id, email, tier, default_organization_id) values
  ('00000000-0000-0000-0000-000000000001', 'auth0|1', 'stale@test',   'starter',    '00000000-0000-0000-0000-00000000000a'),
  ('00000000-0000-0000-0000-000000000002', 'auth0|2', 'noorg@test',   'growth',     null),
  ('00000000-0000-0000-0000-000000000003', 'auth0|3', 'free@test',    'enterprise', '00000000-0000-0000-0000-00000000000b'),
  ('00000000-0000-0000-0000-000000000004', 'auth0|4', 'teammate@test','starter',    '00000000-0000-0000-0000-00000000000a');

-- A writer that may update organizations but has no grant on users — proves the
-- propagation trigger does not depend on the caller's privileges on users. It bypasses RLS
-- as the real writer, service_role, does; organizations' read policies are not under test.
create role org_writer nologin bypassrls;
grant usage on schema public to org_writer;
grant select, update on public.organizations to org_writer;
