-- Seed rows for the org-judge-change-notices test, on the users-tier-derivation orgs and users:
--   ...0a has two active owners (1 and 4), a suspended owner (2) and an admin (3); it already holds a
--   key from before the migration, which must not produce a notice.

\ir ../users-tier-derivation/fixture.sql

insert into public.organization_memberships (organization_id, user_id, role, status) values
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000001', 'owner', 'active'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000004', 'owner', 'active'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000002', 'owner', 'suspended'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000003', 'admin', 'active');

insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id, key_fingerprint, updated_by)
  values ('00000000-0000-0000-0000-00000000000a', 'anthropic', 'org-a-anthropic-1', 'cfg-a-anthropic-1',
    'sha256:1111111111111111111111111111111111111111111111111111111111111111', '00000000-0000-0000-0000-000000000001');
