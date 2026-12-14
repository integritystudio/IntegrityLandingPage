-- Seed rows for the key-binding-policy migration test: the provider-accounts seed, with
-- free-org (...0b) on many-to-one, user 3 its owner and user 1 an admin of it.

\ir ../provider-accounts/fixture.sql

update public.organizations set key_binding_policy = 'many-to-one' where id = '00000000-0000-0000-0000-00000000000b';
update public.organization_memberships set role = 'owner'
 where organization_id = '00000000-0000-0000-0000-00000000000b' and user_id = '00000000-0000-0000-0000-000000000003';
insert into public.organization_memberships (organization_id, user_id, role, status) values
  ('00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000001', 'admin', 'active');
