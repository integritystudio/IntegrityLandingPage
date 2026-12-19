-- One judge key per provider, one active model (observability-toolkit
-- docs/roadmap/judge-byok-route.md § One key per provider, one active model; review finding D9
-- in docs/reviews/ORG_JUDGE_CONFIG_REVIEW.md).
--
-- Until now org_judge_configs (20261122000000) was one row per org holding the provider, the
-- model and the key's alias, so saving a key for a second provider replaced the first. This is
-- the EXPAND step of two:
--
--   1. this file: org_judge_keys holds one key per (org, provider); org_judge_configs becomes
--      the org's active selection (provider, model) and may only name a provider the org holds
--      a key for; judge_org_config reads the alias through the join; judge_org_key reads one
--      stored key by provider.
--   2. 20261217010000_org_judge_configs_drop_key_columns.sql: drops the columns that moved.
--      Applied only after the receiver that reads org_judge_keys is deployed.
--
-- The key itself still never lands here: org_judge_keys keeps the AI Gateway alias and config
-- id, the key's last four characters and a sha256 fingerprint of it, which is not the key.
--
-- Order: apply this file, then deploy the receiver (observability-toolkit
-- services/api-provisioning-receiver), with as little time between the two as possible.
-- What the receiver deployed BEFORE this change does in between:
--   - a save (it writes byok_alias and provider_config_id into org_judge_configs) is copied
--     into org_judge_keys by the trigger below, so judge_org_config keeps answering the live
--     alias, and a save that moves the org to another provider drops the key row of the
--     provider it replaced, as that receiver deletes that key from the gateway;
--   - a removal deletes the org_judge_configs row and the gateway key, and leaves the key's
--     row here: nothing reads it until someone activates that provider without a key, so
--     delete such a row by hand if a removal ran in the window.
-- Rolling the receiver back after the new one has stored a key is NOT safe as it stands: the
-- old receiver's sweep reads org_judge_configs.provider_config_id, which the new receiver does
-- not write, and deletes every gateway key it does not find there. Refill the columns first
--   update public.org_judge_configs c
--      set byok_alias = k.byok_alias, provider_config_id = k.provider_config_id, key_preview = k.key_preview
--     from public.org_judge_keys k
--    where k.organization_id = c.organization_id and k.provider = c.provider;
-- and expect the old receiver to sweep every key that is not an org's active one.
--
-- Safe to re-apply, before or after step 2: the table is created if absent, the backfill
-- skips keys already held, constraints are dropped and added, functions replaced, and
-- everything that touches the moved columns runs only while they exist.

create table if not exists public.org_judge_keys (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  provider text not null constraint org_judge_keys_provider_check check (provider in ('anthropic', 'openai', 'grok')),
  byok_alias text not null constraint org_judge_keys_byok_alias_check check (byok_alias ~ '^[a-z0-9-]{1,64}$'),
  -- One gateway provider config is one key: the receiver's conditional write and its orphan
  -- sweep both identify a key by this id.
  provider_config_id text not null constraint org_judge_keys_provider_config_id_key unique,
  -- The key's last four characters, recorded by the receiver (Cloudflare's own preview is
  -- masked). Rows backfilled below keep whatever preview Cloudflare gave, or none.
  key_preview text,
  -- `sha256:` and the hex digest of the key, as keyFingerprint in the hooks' bindings.json.
  -- Null on backfilled rows: the key was never seen here.
  key_fingerprint text constraint org_judge_keys_key_fingerprint_check check (key_fingerprint ~ '^sha256:[0-9a-f]{64}$'),
  updated_by uuid references public.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (organization_id, provider)
);

-- Written only by the receiver, with the service role, as org_judge_configs is: hosted default
-- privileges grant anon and authenticated every new table in public (20261007010000).
alter table public.org_judge_keys enable row level security;
revoke all on table public.org_judge_keys from anon, authenticated;
grant select, insert, update, delete on table public.org_judge_keys to service_role;

comment on table public.org_judge_keys is
  'One AI Gateway BYOK key per org and provider, for the org''s judge. Holds the alias, the gateway config id, a four-character preview and a sha256 fingerprint; never the key. Service role only.';

-- Everything that reads or writes the columns that move. Skipped once step 2 has dropped them.
do $$
begin
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'org_judge_configs' and column_name = 'byok_alias'
  ) then
    return;
  end if;

  -- The new receiver writes an active selection without them.
  alter table public.org_judge_configs alter column byok_alias drop not null;
  alter table public.org_judge_configs alter column provider_config_id drop not null;

  -- One key row per existing config. A key the table already holds for that provider is
  -- newer than the config's copy (the new receiver wrote it), so it is left alone.
  insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id, key_preview, updated_by, updated_at)
  select c.organization_id, c.provider, c.byok_alias, c.provider_config_id, c.key_preview, c.updated_by, c.updated_at
    from public.org_judge_configs c
   where c.byok_alias is not null and c.provider_config_id is not null
  on conflict (organization_id, provider) do nothing;

  -- Keeps the previous receiver working until the new one is deployed (header, Order). It
  -- fires only for a write that names the moved columns, which the new receiver never does.
  execute $fn$
    create or replace function public.org_judge_configs_mirror_legacy_key()
    returns trigger
    language plpgsql
    set search_path = ''
    as $body$
    begin
      if tg_when = 'AFTER' then
        -- The save moved the org to another provider; that receiver deleted the old key.
        delete from public.org_judge_keys k
         where k.organization_id = old.organization_id and k.provider = old.provider;
        return null;
      end if;
      if new.byok_alias is not null and new.provider_config_id is not null then
        insert into public.org_judge_keys as k
          (organization_id, provider, byok_alias, provider_config_id, key_preview, updated_by, updated_at)
        values
          (new.organization_id, new.provider, new.byok_alias, new.provider_config_id, new.key_preview, new.updated_by, new.updated_at)
        on conflict (organization_id, provider) do update
          set byok_alias = excluded.byok_alias,
              provider_config_id = excluded.provider_config_id,
              key_preview = excluded.key_preview,
              key_fingerprint = null,
              updated_by = excluded.updated_by,
              updated_at = excluded.updated_at;
      end if;
      return new;
    end
    $body$
  $fn$;
  -- A trigger function cannot be called directly, but the hosted default grant is removed
  -- all the same, so no list of what a client role can execute ever names it.
  revoke all on function public.org_judge_configs_mirror_legacy_key() from public, anon, authenticated;

  drop trigger if exists org_judge_configs_mirror_legacy_key on public.org_judge_configs;
  create trigger org_judge_configs_mirror_legacy_key
    before insert or update of byok_alias, provider_config_id on public.org_judge_configs
    for each row execute function public.org_judge_configs_mirror_legacy_key();

  drop trigger if exists org_judge_configs_drop_replaced_legacy_key on public.org_judge_configs;
  create trigger org_judge_configs_drop_replaced_legacy_key
    after update of byok_alias, provider_config_id on public.org_judge_configs
    for each row
    when (old.provider is distinct from new.provider and new.byok_alias is not null and new.provider_config_id is not null)
    execute function public.org_judge_configs_mirror_legacy_key();
end
$$;

-- An org can activate only a provider it holds a key for. ON DELETE CASCADE: deleting the
-- active provider's key clears the active selection in the same statement, so the org is never
-- left pointing at a key that is gone and nothing falls back to another provider's key. The
-- alternative, a plain foreign key and a receiver that deletes the selection first, would
-- refuse the key delete whenever a concurrent save re-activated the provider in between, and a
-- key delete must never be refused (a leaked key has to go at once). Deleting a key the
-- selection does not name touches nothing else.
-- Drop-and-add, so a re-apply leaves one constraint.
alter table public.org_judge_configs drop constraint if exists org_judge_configs_active_key_fkey;
alter table public.org_judge_configs
  add constraint org_judge_configs_active_key_fkey
  foreign key (organization_id, provider)
  references public.org_judge_keys (organization_id, provider)
  on delete cascade;

-- Same signature and columns as 20261210020000, so observability-toolkit's judge route sees one
-- judge per org as before: the active selection, with the alias of that provider's key.
create or replace function public.judge_org_config(p_org_id uuid)
returns table (provider text, model text, byok_alias text)
language sql
stable
security definer
set search_path = ''
as $$
  select c.provider, c.model, k.byok_alias
  from public.org_judge_configs c
  join public.org_judge_keys k
    on k.organization_id = c.organization_id and k.provider = c.provider
  where c.organization_id = p_org_id
$$;

revoke all on function public.judge_org_config(uuid) from public, anon, authenticated;
grant execute on function public.judge_org_config(uuid) to judge_reader;

comment on function public.judge_org_config(uuid) is
  'The provider and model an org named as its judge, with the AI Gateway BYOK alias of that provider''s key, for observability-toolkit''s hosted judge. Callable by judge_reader and service_role only.';

-- One stored key by provider, active or not: the judge route reads back a batch on the key of
-- the provider that queued it, which may no longer be the active one (design review finding 3
-- in judge-byok-route.md). As judge_org_config, it reveals an alias and nothing else, and an
-- alias is useless without the gateway's own token. No row for a provider the org holds no key
-- for.
create or replace function public.judge_org_key(p_org_id uuid, p_provider text)
returns table (provider text, byok_alias text)
language sql
stable
security definer
set search_path = ''
as $$
  select k.provider, k.byok_alias
  from public.org_judge_keys k
  where k.organization_id = p_org_id and k.provider = p_provider
$$;

-- As judge_org_config: hosted default privileges grant EXECUTE to anon, authenticated and
-- service_role on top of PUBLIC.
revoke all on function public.judge_org_key(uuid, text) from public, anon, authenticated;
grant execute on function public.judge_org_key(uuid, text) to judge_reader;

comment on function public.judge_org_key(uuid, text) is
  'The AI Gateway BYOK alias of the key an org stores for one provider, whether or not it is the active one, for observability-toolkit''s hosted judge. Callable by judge_reader and service_role only.';
