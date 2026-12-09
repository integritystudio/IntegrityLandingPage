-- A Postgres role and one function for observability-toolkit's key authorization
-- (services/shared/key-access.ts), so an API key stops working when the account behind
-- it does, without any telemetry Worker holding the service-role key.
--
-- Until now the Workers authorized a key from its AUTH KV record alone, and nothing
-- carries account state into that record: a suspended membership or a blocked user left
-- the key working. api_key_access answers, for one key hash, whether the key's row, its
-- owner and the owner's membership of the key's org still allow it.
--
-- key_auth_reader can execute api_key_access and holds no table grant. The Workers reach
-- it through PostgREST as judge_reader's callers do (20261209000000): `apikey` is the
-- project's publishable key and the bearer is a JWT whose `role` claim is key_auth_reader.
--
-- The key is named by its hash (api_keys.hash, unique; sha256 of the whole token), not
-- by its id: every Worker holds the hash, and KV records written before
-- API-KEY-LAST-USED-NEVER-WRITTEN carry no key id.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'key_auth_reader') then
    create role key_auth_reader nologin noinherit;
  end if;
end
$$;

-- PostgREST connects as `authenticator` and may switch only to roles granted to it.
grant key_auth_reader to authenticator;
grant usage on schema public to key_auth_reader;

-- Always one row. The first reason that applies is the one returned:
--   key_unknown            no api_keys row holds this hash (found = false)
--   key_not_active         status is not 'active', or revoked_at is set
--   key_expired            expires_at is at or before now
--   user_blocked           the key's owner has users.blocked = true (null is not blocked)
--   membership_not_active  the owner has no 'active' membership of the key's org
--                          (no row, 'invited' and 'suspended' alike)
-- and `allowed` is true when none does.
--
-- Billing never refuses: an org on the free plan reads 'inactive'. The plan comes back as
-- judge_org_plan returns it, the api_key_tier text beside the raw billing status, so the
-- caller applies the one entitlement rule the other Workers use (effectivePlan in
-- observability-toolkit services/shared/org-plan.ts). Both are null for an unknown key.
--
-- SECURITY DEFINER runs as the owner, so key_auth_reader needs no table grant. The empty
-- search_path makes every name below schema-qualified.
create or replace function public.api_key_access(p_key_hash text)
returns table (
  found boolean,
  allowed boolean,
  reason text,
  current_plan text,
  billing_status text,
  org_id uuid
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    k.id is not null,
    r.reason is null,
    r.reason,
    case when k.id is not null then public.plan_to_api_key_tier(o.current_plan)::text end,
    o.billing_status,
    k.organization_id
  from (select p_key_hash as hash) q
  left join public.api_keys k on k.hash = q.hash
  left join public.users u on u.id = k.user_id
  left join public.organizations o on o.id = k.organization_id
  left join public.organization_memberships m
    on m.organization_id = k.organization_id and m.user_id = k.user_id
  cross join lateral (
    select case
      when k.id is null then 'key_unknown'
      when k.status <> 'active' or k.revoked_at is not null then 'key_not_active'
      when k.expires_at <= now() then 'key_expired'
      when u.blocked is true then 'user_blocked'
      when m.status is distinct from 'active' then 'membership_not_active'
    end as reason
  ) r
$$;

-- Hosted default privileges grant EXECUTE on every new function in public to anon,
-- authenticated and service_role, on top of PostgreSQL's grant to PUBLIC (20261007010000).
-- Revoked from all but service_role: without this anyone holding the publishable key
-- could test whether a key hash exists and read its org and plan.
revoke all on function public.api_key_access(text) from public, anon, authenticated;
grant execute on function public.api_key_access(text) to key_auth_reader;

comment on function public.api_key_access(text) is
  'Whether the API key with this hash may authenticate (its status, expiry, owner and the owner''s membership of its org), with the org''s plan and billing status. For observability-toolkit''s key authorization. Callable by key_auth_reader and service_role only.';
