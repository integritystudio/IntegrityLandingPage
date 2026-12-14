-- Seed rows for the api-keys-restrict-delete migration test (UA13). The schema is built from
-- the migrations before it (FROM_MIGRATIONS in run.sh): api_keys' two CASCADE foreign keys,
-- and the auth.users -> users.auth_user_id CASCADE that a Supabase admin deleteUser fires.

insert into auth.users (id) values
  ('00000000-0000-0000-0000-000000000001'),  -- holds an active key
  ('00000000-0000-0000-0000-000000000002'),  -- holds only a revoked key
  ('00000000-0000-0000-0000-000000000003');  -- holds no key

insert into public.organizations (id, slug, name) values
  ('00000000-0000-0000-0000-00000000000a', 'keyed-org', 'Keyed'),
  ('00000000-0000-0000-0000-00000000000b', 'keyless-org', 'Keyless');

insert into public.users (id, auth0_id, auth_user_id, email) values
  ('00000000-0000-0000-0000-000000000001', 'auth0|keyholder', '00000000-0000-0000-0000-000000000001', 'keyholder@test'),
  ('00000000-0000-0000-0000-000000000002', 'auth0|revoked', '00000000-0000-0000-0000-000000000002', 'revoked@test'),
  ('00000000-0000-0000-0000-000000000003', 'auth0|keyless', '00000000-0000-0000-0000-000000000003', 'keyless@test');

insert into public.organization_memberships (organization_id, user_id, role) values
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000001', 'owner'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000002', 'member'),
  ('00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000003', 'owner');

insert into public.api_keys (user_id, organization_id, prefix, hash, status, revoked_at) values
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pfx00001', 'h-active',  'active',  null),
  ('00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000a', 'pfx00002', 'h-revoked', 'revoked', now());
