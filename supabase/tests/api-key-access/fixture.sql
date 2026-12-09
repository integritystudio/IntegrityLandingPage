-- Fixture for the api-key-access migration test.
--
-- Starts from the judge-reader fixture (organizations with billing_status, users, the
-- four hosted roles and the hosted default privileges) and its migration, so both reader
-- roles exist and each can be shown not to reach the other's function. Adds the slices
-- api_key_access joins: users.blocked, organization_memberships and api_keys.

\ir ../judge-reader/fixture.sql
\ir ../../migrations/20261209000000_judge_reader_role.sql

-- Nullable with a default, as in production (20260319000000).
alter table public.users add column blocked boolean default false;

create type public.api_key_status as enum ('active', 'revoked', 'expired', 'inactive');

create table public.organization_memberships (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  status text not null default 'active' check (status in ('active', 'invited', 'suspended')),
  unique (organization_id, user_id)
);

create table public.api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  hash text not null unique,
  status public.api_key_status not null default 'active',
  expires_at timestamptz,
  revoked_at timestamptz,
  constraint revoked_has_timestamp check (status <> 'revoked' or revoked_at is not null)
);

-- Hosted Supabase grants the API roles every table in public; the tables above were
-- created after the judge-reader fixture's grant.
grant all on all tables in schema public to anon, authenticated, service_role;

-- Users, on top of the base fixture's 1 (growth-org), 3 (free-org) and 4 (growth-org):
--   5 blocked          6 blocked is null     7 suspended in growth-org
--   8 invited to growth-org                  9 member of no org
insert into public.users (id, email, blocked) values
  ('00000000-0000-0000-0000-000000000005', 'blocked@test', true),
  ('00000000-0000-0000-0000-000000000006', 'nullblocked@test', null),
  ('00000000-0000-0000-0000-000000000007', 'suspended@test', false),
  ('00000000-0000-0000-0000-000000000008', 'invited@test', false),
  ('00000000-0000-0000-0000-000000000009', 'nomember@test', false);

-- Orgs: ...0a growth/active, ...0b free/active, ...0c enterprise/past_due.
insert into public.organization_memberships (organization_id, user_id, status) values
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000001', 'active'),
  ('00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-000000000003', 'active'),
  ('00000000-0000-0000-0000-00000000000c', '00000000-0000-0000-0000-000000000004', 'active'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000005', 'active'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000006', 'active'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000007', 'suspended'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000008', 'invited');

insert into public.api_keys (user_id, organization_id, hash, status, expires_at, revoked_at) values
  -- allowed
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'h-ok',            'active',   null, null),
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'h-future',        'active',   now() + interval '1 day', null),
  ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-00000000000b', 'h-free',          'active',   null, null),
  ('00000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-00000000000c', 'h-pastdue',       'active',   null, null),
  ('00000000-0000-0000-0000-000000000006', '00000000-0000-0000-0000-00000000000a', 'h-nullblocked',   'active',   null, null),
  -- key_not_active
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'h-inactive',      'inactive', null, null),
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'h-revoked',       'revoked',  null, now()),
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'h-status-expired','expired',  null, null),
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'h-revoked-at',    'active',   null, now()),
  -- key_expired
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'h-expired',       'active',   now() - interval '1 second', null),
  -- user_blocked
  ('00000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-00000000000a', 'h-blocked',       'active',   null, null),
  -- membership_not_active
  ('00000000-0000-0000-0000-000000000007', '00000000-0000-0000-0000-00000000000a', 'h-suspended',     'active',   null, null),
  ('00000000-0000-0000-0000-000000000008', '00000000-0000-0000-0000-00000000000a', 'h-invited',       'active',   null, null),
  ('00000000-0000-0000-0000-000000000009', '00000000-0000-0000-0000-00000000000a', 'h-nomember',      'active',   null, null),
  -- user 1 is an active member of growth-org, but this key belongs to free-org
  ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000b', 'h-otherorg',      'active',   null, null),
  -- precedence: more than one reason applies
  ('00000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-00000000000a', 'h-inactive-blocked', 'inactive', now() - interval '1 day', null),
  ('00000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-00000000000a', 'h-expired-blocked',  'active',   now() - interval '1 day', null),
  ('00000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-00000000000b', 'h-blocked-nomember', 'active',   null, null);
