-- Seed rows for the drop-client-write-policies migration test. The schema, every RLS policy
-- production holds on `users` and `api_keys`, the on_user_created trigger and the API roles'
-- grants come from the migrations before it and _lib/supabase-platform.sql (pg-harness.sh).

insert into public.organizations (id, slug, name) values
  ('00000000-0000-0000-0000-00000000000a', 'org-a', 'Org A'),
  ('00000000-0000-0000-0000-00000000000b', 'org-b', 'Org B');

-- planted:  a Supabase Auth account that created its own row before the migration ran,
--           with auth0_id set to its own uuid so the api_keys policies match it.
-- customer: provisioned by /signup. auth0_id is an Auth0 sub; no JWT ever carries its id.
-- linked:   a customer bridged to Supabase Auth account ...c3 through auth_user_links.
insert into public.users (id, auth0_id, email) values
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000001', 'planted@test'),
  ('00000000-0000-0000-0000-000000000002', 'auth0|customer', 'customer@test'),
  ('00000000-0000-0000-0000-000000000003', 'auth0|linked', 'linked@test');

insert into auth.users (id) values ('00000000-0000-0000-0000-0000000000c3');

insert into public.auth_user_links (auth_user_id, app_user_id) values
  ('00000000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-000000000003');

insert into public.api_keys (id, user_id, organization_id, prefix, hash) values
  ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'planted0', 'hash-planted'),
  ('00000000-0000-0000-0000-0000000000f2', '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000b', 'customer', 'hash-customer'),
  ('00000000-0000-0000-0000-0000000000f3', '00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000b', 'linked00', 'hash-linked');
