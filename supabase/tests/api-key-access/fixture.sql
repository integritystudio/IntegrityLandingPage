-- Seed rows for the api-key-access migration test. The schema, both reader roles' migrations
-- included, comes from the migrations before it (FROM_MIGRATIONS in run.sh).
--
-- Orgs: ...0a growth/active, ...0b free/active, ...0c enterprise/past_due,
-- ...0d 'GROWTH'/active (the mapping is case-insensitive), ...0e 'legacy-pro'/active.

-- A billing status other than inactive needs a Stripe customer (20260731030000).
insert into public.organizations (id, slug, name, current_plan, billing_status, stripe_customer_id) values
  ('00000000-0000-0000-0000-00000000000a', 'growth-org',     'Growth',     'growth',     'active',   'cus_growth'),
  ('00000000-0000-0000-0000-00000000000b', 'free-org',       'Free',       'free',       'active',   'cus_free'),
  ('00000000-0000-0000-0000-00000000000c', 'enterprise-org', 'Enterprise', 'enterprise', 'past_due', 'cus_enterprise'),
  ('00000000-0000-0000-0000-00000000000d', 'shouted-org',    'Shouted',    'GROWTH',     'active',   'cus_shouted'),
  ('00000000-0000-0000-0000-00000000000e', 'legacy-org',     'Legacy',     'legacy-pro', 'active',   'cus_legacy');

insert into public.users (id, auth0_id, email, default_organization_id) values
  ('00000000-0000-0000-0000-000000000001', 'auth0|1', 'stale@test',    '00000000-0000-0000-0000-00000000000a'),
  ('00000000-0000-0000-0000-000000000003', 'auth0|3', 'free@test',     '00000000-0000-0000-0000-00000000000b'),
  ('00000000-0000-0000-0000-000000000004', 'auth0|4', 'teammate@test', '00000000-0000-0000-0000-00000000000c');

-- Users, on top of 1 (growth-org), 3 (free-org) and 4 (enterprise-org):
--   5 blocked          6 blocked is null     7 suspended in growth-org
--   8 invited to growth-org                  9 member of no org
insert into public.users (id, auth0_id, email, blocked) values
  ('00000000-0000-0000-0000-000000000005', 'auth0|5', 'blocked@test', true),
  ('00000000-0000-0000-0000-000000000006', 'auth0|6', 'nullblocked@test', null),
  ('00000000-0000-0000-0000-000000000007', 'auth0|7', 'suspended@test', false),
  ('00000000-0000-0000-0000-000000000008', 'auth0|8', 'invited@test', false),
  ('00000000-0000-0000-0000-000000000009', 'auth0|9', 'nomember@test', false);

-- Orgs: ...0a growth/active, ...0b free/active, ...0c enterprise/past_due.
insert into public.organization_memberships (organization_id, user_id, role, status) values
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000001', 'member', 'active'),
  ('00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000003', 'member', 'active'),
  ('00000000-0000-0000-0000-00000000000c', '00000000-0000-0000-0000-000000000004', 'member', 'active'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000005', 'member', 'active'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000006', 'member', 'active'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000007', 'member', 'suspended'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000008', 'member', 'invited');

insert into public.api_keys (user_id, organization_id, prefix, hash, status, expires_at, revoked_at) values
  -- allowed
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pfx00001', 'h-ok',            'active',   null, null),
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pfx00002', 'h-future',        'active',   now() + interval '1 day', null),
  ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000b', 'pfx00003', 'h-free',          'active',   null, null),
  ('00000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-00000000000c', 'pfx00004', 'h-pastdue',       'active',   null, null),
  ('00000000-0000-0000-0000-000000000006', '00000000-0000-0000-0000-00000000000a', 'pfx00005', 'h-nullblocked',   'active',   null, null),
  -- key_not_active
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pfx00006', 'h-inactive',      'inactive', null, null),
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pfx00007', 'h-revoked',       'revoked',  null, now()),
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pfx00008', 'h-status-expired','expired',  null, null),
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pfx00009', 'h-revoked-at',    'active',   null, now()),
  -- key_expired
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'pfx00010', 'h-expired',       'active',   now() - interval '1 second', null),
  -- user_blocked
  ('00000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-00000000000a', 'pfx00011', 'h-blocked',       'active',   null, null),
  -- membership_not_active
  ('00000000-0000-0000-0000-000000000007', '00000000-0000-0000-0000-00000000000a', 'pfx00012', 'h-suspended',     'active',   null, null),
  ('00000000-0000-0000-0000-000000000008', '00000000-0000-0000-0000-00000000000a', 'pfx00013', 'h-invited',       'active',   null, null),
  ('00000000-0000-0000-0000-000000000009', '00000000-0000-0000-0000-00000000000a', 'pfx00014', 'h-nomember',      'active',   null, null),
  -- user 1 is an active member of growth-org, but this key belongs to free-org
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000b', 'pfx00015', 'h-otherorg',      'active',   null, null),
  -- precedence: more than one reason applies
  ('00000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-00000000000a', 'pfx00016', 'h-inactive-blocked', 'inactive', now() - interval '1 day', null),
  ('00000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-00000000000a', 'pfx00017', 'h-expired-blocked',  'active',   now() - interval '1 day', null),
  ('00000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-00000000000b', 'pfx00018', 'h-blocked-nomember', 'active',   null, null);
