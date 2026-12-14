-- Seed rows for the default-org-from-membership migration test (CR50). The schema, the UA04
-- tier triggers it hands off to included, comes from the migrations before it
-- (pg-harness.sh), so the suite proves `tier` follows once a default exists.
-- Rows are seeded BEFORE the CR50 migration runs so its backfill is exercised.

insert into public.organizations (id, slug, name, current_plan) values
  ('00000000-0000-0000-0000-00000000000a', 'growth-org',     'Growth',     'growth'),
  ('00000000-0000-0000-0000-00000000000b', 'free-org',       'Free',       'free'),
  ('00000000-0000-0000-0000-00000000000c', 'enterprise-org', 'Enterprise', 'enterprise');

insert into public.users (id, auth0_id, email, default_organization_id) values
  -- The CR50 shape: memberships, no default. The OLDER membership is a plain
  -- member of growth-org, so the backfill must take age over role.
  ('00000000-0000-0000-0000-000000000001', 'auth0|nodefault@test', 'nodefault@test', null),
  ('00000000-0000-0000-0000-000000000002', 'auth0|chosen@test', 'chosen@test',    '00000000-0000-0000-0000-00000000000c'),
  ('00000000-0000-0000-0000-000000000003', 'auth0|invited@test', 'invited@test',   null),
  ('00000000-0000-0000-0000-000000000004', 'auth0|orphan@test', 'orphan@test',    null),
  -- Two memberships each with one created_at, as a single transaction's now() gives:
  -- the backfill must break the tie by membership id, whatever order they arrive in.
  ('00000000-0000-0000-0000-000000000005', 'auth0|tie-a@test', 'tie-a@test',     null),
  ('00000000-0000-0000-0000-000000000006', 'auth0|tie-b@test', 'tie-b@test',     null);

insert into public.organization_memberships (organization_id, user_id, role, status, created_at) values
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000001', 'member', 'active',  '2026-09-01'),
  ('00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000001', 'owner',  'active',  '2026-09-02'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000002', 'owner',  'active',  '2026-09-01'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000003', 'member', 'invited', '2026-09-01');

-- The tie pairs: tie-a's higher id arrives first, tie-b's lower id arrives first. An
-- order by created_at alone returns one arrival order for both, so it gets one wrong.
insert into public.organization_memberships (id, organization_id, user_id, role, status, created_at) values
  ('00000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000005', 'owner', 'active', '2026-09-03'),
  ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000005', 'owner', 'active', '2026-09-03'),
  ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000006', 'owner', 'active', '2026-09-03'),
  ('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000006', 'owner', 'active', '2026-09-03');

-- A writer that may write memberships but has no grant on users, like a
-- provisioning path — proves the trigger does not depend on the caller's
-- privileges on users.
-- It bypasses RLS as the real writer, service_role, does.
create role membership_writer nologin bypassrls;
grant usage on schema public to membership_writer;
grant select, insert, update on public.organization_memberships to membership_writer;
