-- Fixture for the provider-accounts migration test.
--
-- The api-key-access fixture (users, organizations, active memberships, api_keys with
-- production's status enum and revoked_at check, the hosted API roles and default
-- privileges), a stand-in for current_app_user_id() (20261007000000) that reads the
-- caller's users id from a setting, and the keys the assertions bind to.

\ir ../api-key-access/fixture.sql

create function public.current_app_user_id() returns uuid
language sql
stable
as $$ select nullif(current_setting('test.app_user_id', true), '')::uuid $$;

-- Users: ...01 and ...04 in growth-org (...0a), ...03 in free-org (...0b).
-- Keys (id suffix):
--   k1 01  user 1, growth-org, active      k2 02  user 1, growth-org, active
--   k3 03  user 4, growth-org, active      k4 04  user 1, growth-org, revoked
--   k5 05  user 1, growth-org, inactive    k6 06  user 3, free-org, active
--   k7 07  user 3, free-org, active        k8 08  user 1, free-org, active
insert into public.api_keys (id, user_id, organization_id, hash, status, revoked_at) values
  ('10000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pa-k1', 'active',   null),
  ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pa-k2', 'active',   null),
  ('10000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-00000000000a', 'pa-k3', 'active',   null),
  ('10000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pa-k4', 'revoked',  now()),
  ('10000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pa-k5', 'inactive', null),
  ('10000000-0000-0000-0000-000000000006', '00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000b', 'pa-k6', 'active',   null),
  ('10000000-0000-0000-0000-000000000007', '00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000b', 'pa-k7', 'active',   null),
  ('10000000-0000-0000-0000-000000000008', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000b', 'pa-k8', 'active',   null);
