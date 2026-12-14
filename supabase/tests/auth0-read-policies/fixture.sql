-- Seed rows for the auth0-sub-read-policies migration test. The schema comes from the
-- migrations before it (pg-harness.sh): users and api_keys as CR61 left them,
-- every other table whose read policy names the caller with the policies the ledger gives
-- it, and user_ancestor_org_ids() as 20260731010000 wrote it. The whole read chain is real,
-- so a policy that reads a table with RLS on and no policy matches nothing here as it would
-- there (README trap 3).
--
-- On top of the client-write-policies seed (planted ...01 with auth0_id = its own uuid,
-- customer ...02 auth0|customer, linked ...03 auth0|linked bridged to Supabase Auth ...c3,
-- keys f1-f3, orgs org-a / org-b):
--   other     auth0|other, admin of org-b
--   org-parent  parent of org-a, reachable only through the ancestor walk
--   customer  owner of org-a, suspended member of org-b (must grant nothing on org-b)
--   linked    plain member of org-b

\ir ../client-write-policies/fixture.sql

insert into public.users (id, auth0_id, email) values
  ('00000000-0000-0000-0000-000000000004', 'auth0|other', 'other@test');

insert into public.organizations (id, slug, name) values
  ('00000000-0000-0000-0000-0000000000aa', 'org-parent', 'Org Parent');
update public.organizations
   set parent_organization_id = '00000000-0000-0000-0000-0000000000aa'
 where slug = 'org-a';

insert into public.organization_memberships (organization_id, user_id, role, status) values
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000002', 'owner',  'active'),
  ('00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000002', 'member', 'suspended'),
  ('00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000003', 'member', 'active'),
  ('00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000004', 'admin',  'active');

insert into public.api_keys (id, user_id, organization_id, prefix, hash) values
  ('00000000-0000-0000-0000-0000000000f4', '00000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-00000000000b', 'other000', 'hash-other');

insert into public.subscriptions (organization_id, stripe_subscription_id, status) values
  ('00000000-0000-0000-0000-00000000000a', 'sub_a', 'active'),
  ('00000000-0000-0000-0000-00000000000b', 'sub_b', 'active');

insert into public.entitlements (organization_id, feature_key) values
  ('00000000-0000-0000-0000-00000000000a', 'feat-a'),
  ('00000000-0000-0000-0000-00000000000b', 'feat-b');

insert into public.usage_events (organization_id, route, request_id, source, metric_key) values
  ('00000000-0000-0000-0000-00000000000a', '/v1/ingest', 'req-a', 'api', 'ue-a'),
  ('00000000-0000-0000-0000-00000000000b', '/v1/ingest', 'req-b', 'api', 'ue-b');

insert into public.usage_buckets_daily (organization_id, bucket_date, metric_key) values
  ('00000000-0000-0000-0000-00000000000a', '2026-10-01', 'ub-a'),
  ('00000000-0000-0000-0000-00000000000b', '2026-10-01', 'ub-b');

insert into public.user_activity (user_id, activity_type) values
  ('00000000-0000-0000-0000-000000000002', 'act-customer'),
  ('00000000-0000-0000-0000-000000000004', 'act-other');

insert into public.audit_log (organization_id, action, target_type, target_id) values
  ('00000000-0000-0000-0000-00000000000a', 'al-a', 'organization', 'org-a'),
  ('00000000-0000-0000-0000-00000000000b', 'al-b', 'organization', 'org-b');

insert into public.billing_event_log (organization_id, stripe_event_id, event_type, payload) values
  ('00000000-0000-0000-0000-00000000000a', 'evt_a', 'invoice.paid', '{}'),
  ('00000000-0000-0000-0000-00000000000b', 'evt_b', 'invoice.paid', '{}');


-- Pre-check: the fixture reproduces the defect. Under an Auth0 subject the users read
-- raises 22P02 before the migration; if it does not, the fixture is not production's shape
-- and the suite would prove nothing.
begin;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"auth0|customer","role":"authenticated"}', true);
do $$
begin
  perform count(*) from public.users;
  raise exception 'FIXTURE BROKEN: a users read under an Auth0 subject did not raise before the migration';
exception when invalid_text_representation then
  raise notice 'pre-check: a users read under an Auth0 subject raises 22P02 before the migration';
end $$;
do $$
begin
  perform count(*) from public.organizations;
  raise exception 'FIXTURE BROKEN: an organizations read under an Auth0 subject did not raise before the migration';
exception when invalid_text_representation then
  raise notice 'pre-check: an organizations read under an Auth0 subject raises 22P02 before the migration';
end $$;
rollback;
