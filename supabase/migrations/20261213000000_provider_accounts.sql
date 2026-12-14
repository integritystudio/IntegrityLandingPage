-- Provider-account registry (identity key resolution, Phase 2; env-settings
-- docs/architecture/IDENTITY_KEY_RESOLUTION.md "Phase 2 contract").
--
-- A provider account (one Claude account, say) is named only by account_ref_digest, the
-- lowercase hex sha256 of its ref; the raw ref never reaches the server. Each active
-- digest is bound to exactly one API key. organizations.key_binding_policy is the org's
-- ceiling on how many digests one key may carry: 'one-to-one' (the default) or
-- 'many-to-one'.
--
-- Written only by the provider-accounts, api-keys-revoke and api-keys-rotate Edge
-- Functions with the service key. enforce_provider_account_binding guards every write
-- that makes or moves an active row, so a direct write cannot bind a digest to another
-- user's key, to another org's key, to a key that is not active, or a second digest to
-- one key under 'one-to-one'. Every refusal is raised as an exception whose message
-- carries one of these codes, which the Edge Functions match on:
--
--   provider_account_already_bound      the digest already has an active row
--   provider_account_key_already_bound  'one-to-one' and the key already has an active row
--   provider_account_key_not_active     no such key, or it is not active
--   provider_account_key_mismatch       the key belongs to another user or org
--
-- An active row always points at an active key: revoking a key revokes its rows
-- (revoke_provider_accounts_of_revoked_key), so a digest whose key was revoked can be
-- enrolled again and is not listed. api-keys-rotate moves the rows before it revokes
-- the old key.
--
-- Hosted default privileges grant EXECUTE on every new function in public, and every
-- table privilege, to anon and authenticated (20261007010000), so both are revoked from
-- those roles explicitly, not only from PUBLIC.

alter table public.organizations
  add column key_binding_policy text not null default 'one-to-one'
  constraint organizations_key_binding_policy_check
    check (key_binding_policy in ('one-to-one', 'many-to-one'));

create table public.provider_accounts (
  id uuid primary key default gen_random_uuid(),
  account_ref_digest text not null
    constraint provider_accounts_account_ref_digest_check check (account_ref_digest ~ '^[0-9a-f]{64}$'),
  api_key_id uuid not null references public.api_keys(id) on delete restrict,
  user_id uuid not null references public.users(id) on delete restrict,
  organization_id uuid not null references public.organizations(id) on delete restrict,
  label text
    constraint provider_accounts_label_length_check check (char_length(label) <= 100),
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create unique index provider_accounts_active_digest_key
  on public.provider_accounts (account_ref_digest) where revoked_at is null;
create index provider_accounts_active_api_key_idx
  on public.provider_accounts (api_key_id) where revoked_at is null;
create index provider_accounts_active_user_idx
  on public.provider_accounts (user_id) where revoked_at is null;

alter table public.provider_accounts enable row level security;
revoke all on table public.provider_accounts from anon, authenticated;
grant select on table public.provider_accounts to authenticated;
grant select, insert, update on table public.provider_accounts to service_role;

drop policy if exists provider_accounts_read_own on public.provider_accounts;
create policy provider_accounts_read_own on public.provider_accounts
  for select to authenticated
  using (user_id = public.current_app_user_id());

-- Locks the key row first, so two binds to one key queue and the second sees the first.
-- SECURITY DEFINER so the checks read api_keys and organizations whatever the writer may.
create function public.enforce_provider_account_binding() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_key_user uuid;
  v_key_org uuid;
  v_key_active boolean;
  v_policy text;
begin
  if new.revoked_at is not null then
    return new;
  end if;

  select k.user_id, k.organization_id, k.status = 'active' and k.revoked_at is null
    into v_key_user, v_key_org, v_key_active
    from public.api_keys k
   where k.id = new.api_key_id
     for update;
  if not found or not v_key_active then
    raise exception 'provider_account_key_not_active';
  end if;
  if v_key_user <> new.user_id or v_key_org <> new.organization_id then
    raise exception 'provider_account_key_mismatch';
  end if;

  if exists (select 1 from public.provider_accounts p
              where p.account_ref_digest = new.account_ref_digest
                and p.revoked_at is null
                and p.id <> new.id) then
    raise exception 'provider_account_already_bound';
  end if;

  select o.key_binding_policy into v_policy from public.organizations o where o.id = new.organization_id;
  if v_policy = 'one-to-one'
     and exists (select 1 from public.provider_accounts p
                  where p.api_key_id = new.api_key_id
                    and p.revoked_at is null
                    and p.id <> new.id) then
    raise exception 'provider_account_key_already_bound';
  end if;

  return new;
end $$;

create trigger provider_accounts_enforce_binding
  before insert or update of account_ref_digest, api_key_id, user_id, organization_id, revoked_at
  on public.provider_accounts
  for each row execute function public.enforce_provider_account_binding();

create function public.revoke_provider_accounts_of_revoked_key() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.provider_accounts
     set revoked_at = coalesce(new.revoked_at, now())
   where api_key_id = new.id
     and revoked_at is null;
  return null;
end $$;

create trigger api_keys_revoke_provider_accounts
  after update of status on public.api_keys
  for each row
  when (new.status = 'revoked' and old.status is distinct from new.status)
  execute function public.revoke_provider_accounts_of_revoked_key();

-- Binds a digest to a key in the key's org and returns the new row's id. The trigger
-- does the checking; a unique violation that races past its digest check (two binds of
-- one digest to different keys) is reported with the same code.
create function public.bind_provider_account(
  p_user_id uuid,
  p_api_key_id uuid,
  p_account_ref_digest text,
  p_label text default null
) returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_org uuid;
  v_id uuid;
begin
  select k.organization_id into v_org from public.api_keys k where k.id = p_api_key_id;
  if not found then
    raise exception 'provider_account_key_not_active';
  end if;

  insert into public.provider_accounts (account_ref_digest, api_key_id, user_id, organization_id, label)
    values (p_account_ref_digest, p_api_key_id, p_user_id, v_org, p_label)
    returning id into v_id;
  return v_id;
exception when unique_violation then
  raise exception 'provider_account_already_bound';
end $$;

revoke execute on function public.enforce_provider_account_binding() from public, anon, authenticated;
revoke execute on function public.revoke_provider_accounts_of_revoked_key() from public, anon, authenticated;
revoke execute on function public.bind_provider_account(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.bind_provider_account(uuid, uuid, text, text) to service_role;

comment on column public.organizations.key_binding_policy is
  'How many provider accounts one API key may carry: one-to-one (default) or many-to-one. The org''s ceiling; clients may only tighten it.';
comment on table public.provider_accounts is
  'Provider accounts (by sha256 digest of the account ref) bound to API keys. One active row per digest; under one-to-one, one per key. Service-written only.';
