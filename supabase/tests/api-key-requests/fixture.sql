-- Seed rows for the api-key-requests migration test. The schema, the API roles and the hosted
-- default privileges come from the migrations before it (FROM_MIGRATIONS in run.sh), so the
-- migration's revokes are tested against the grants they must remove (20261007010000).

insert into public.organizations (id, slug, name) values
  ('00000000-0000-0000-0000-00000000000a', 'org-a', 'Org A');

insert into public.users (id, auth0_id, email) values
  ('00000000-0000-0000-0000-000000000001', 'auth0|owner', 'owner@test');
