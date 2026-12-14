-- Seed rows for the provider-accounts migration test: the api-key-access seed (users,
-- organizations, memberships, keys) and the keys the assertions bind to. The schema comes
-- from the migrations before it (FROM_MIGRATIONS in run.sh), current_app_user_id() included,
-- so a signed-in caller is named by an Auth0 subject in request.jwt.claims.

\ir ../api-key-access/fixture.sql

-- Users: ...01 and ...04 in growth-org (...0a), ...03 in free-org (...0b).
-- Keys (id suffix):
--   k1 01  user 1, growth-org, active      k2 02  user 1, growth-org, active
--   k3 03  user 4, growth-org, active      k4 04  user 1, growth-org, revoked
--   k5 05  user 1, growth-org, inactive    k6 06  user 3, free-org, active
--   k7 07  user 3, free-org, active        k8 08  user 1, free-org, active
insert into public.api_keys (id, user_id, organization_id, prefix, hash, status, revoked_at) values
  ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pak10000', 'pa-k1', 'active',   null),
  ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pak20000', 'pa-k2', 'active',   null),
  ('10000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-00000000000a', 'pak30000', 'pa-k3', 'active',   null),
  ('10000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pak40000', 'pa-k4', 'revoked',  now()),
  ('10000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pak50000', 'pa-k5', 'inactive', null),
  ('10000000-0000-0000-0000-000000000006', '00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000b', 'pak60000', 'pa-k6', 'active',   null),
  ('10000000-0000-0000-0000-000000000007', '00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000b', 'pak70000', 'pa-k7', 'active',   null),
  ('10000000-0000-0000-0000-000000000008', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000b', 'pak80000', 'pa-k8', 'active',   null);
