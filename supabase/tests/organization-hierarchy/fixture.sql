-- Seed rows for the organization-hierarchy migration test. The schema, the phase-1 RLS
-- policies over organizations, memberships and auth_user_links included, comes from the
-- migrations before it (pg-harness.sh). Real prd ids so failures name orgs that
-- exist. A test signs in by setting request.jwt.claims' sub to an auth.users id.

insert into public.organizations (id, slug, name, type, current_plan) values
  ('29edb193-ae7f-4863-9bb6-e245da74ec1f', 'integrity-studio-ai', 'Integrity Studio AI', 'organization', 'enterprise'),
  ('38567a26-c19c-4b34-9c42-d377761bb50c', 'team-integritystudio.ai', 'integritystudio.ai', 'team', 'starter'),
  ('7383d8d2-f218-4e50-b3b5-c53fd01bf755', 'team-gmail.com', 'gmail.com', 'team', 'starter'),
  ('f4286657-da73-4174-9e49-937f1bb6097f', 'home', 'Integrity Studio — Home', 'personal', 'enterprise');

insert into public.users (id, auth0_id, email) values
  ('11111111-1111-1111-1111-111111111111', 'auth0|chandra', 'chandra@integritystudio.ai'),
  ('22222222-2222-2222-2222-222222222222', 'auth0|outsider', 'outsider@example.com');

-- chandra: active member of the CHILD org only. Should gain the parent.
insert into public.organization_memberships (organization_id, user_id, role, status) values
  ('38567a26-c19c-4b34-9c42-d377761bb50c', '11111111-1111-1111-1111-111111111111', 'admin', 'active');

-- outsider: member of an unrelated, parentless team org. Should gain nothing.
insert into public.organization_memberships (organization_id, user_id, role, status) values
  ('7383d8d2-f218-4e50-b3b5-c53fd01bf755', '22222222-2222-2222-2222-222222222222', 'member', 'active');

-- prd has ZERO auth_user_links rows, which is why its organizations policies
-- currently match nothing for anyone. The fixture populates the table so the
-- policies are actually exercised — otherwise every test passes vacuously.
insert into auth.users (id) values
  ('aaaaaaaa-0000-0000-0000-000000000001'),
  ('aaaaaaaa-0000-0000-0000-000000000002'),
  ('aaaaaaaa-0000-0000-0000-000000000003'),
  ('aaaaaaaa-0000-0000-0000-000000000004');

insert into public.auth_user_links (app_user_id, auth_user_id) values
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000001'),
  ('22222222-2222-2222-2222-222222222222', 'aaaaaaaa-0000-0000-0000-000000000002');
