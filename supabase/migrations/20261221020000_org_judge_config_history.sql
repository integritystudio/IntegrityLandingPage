-- Who changed an org's judge, and how (observability-toolkit docs/roadmap/judge-byok-route.md,
-- design review finding 7, accepted 2026-12-17).
--
-- org_judge_keys.updated_by names the last writer only, and a delete leaves no row, so who set a
-- judge and who removed it survived only in the receiver's Worker log and Sentry. A key swap sends
-- the org's turns to another vendor account, so the trail belongs in the database.
--
--   - org_judge_config_history: append-only, one row per change to a key or to the active
--     selection, written by triggers in the change's own statement, so a change and its row
--     commit or roll back together.
--   - The actor: the receiver writes through PostgREST, which exposes each request's headers as
--     the `request.headers` setting. A trigger takes the user id from `x-judge-actor`, else from
--     the row's updated_by (inserts and updates only); a write with neither, such as a hand
--     delete, records no actor.
--
-- Safe to re-apply: the table is created if absent, functions replaced, triggers dropped and added.

create table if not exists public.org_judge_config_history (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  actor uuid references public.users(id) on delete set null,
  action text not null constraint org_judge_config_history_action_check
    check (action in ('key_stored', 'key_replaced', 'key_removed', 'model_set', 'model_cleared')),
  provider text not null constraint org_judge_config_history_provider_check check (provider in ('anthropic', 'openai', 'grok')),
  model text,
  key_fingerprint text,
  changed_at timestamptz not null default now()
);

create index if not exists org_judge_config_history_org_changed_at_idx
  on public.org_judge_config_history (organization_id, changed_at desc);

-- Append-only: the service role may read and add rows, never change or remove one. Rows go only
-- when their org does, by the foreign key's cascade.
alter table public.org_judge_config_history enable row level security;
revoke all on table public.org_judge_config_history from anon, authenticated, service_role;
grant select, insert on table public.org_judge_config_history to service_role;

comment on table public.org_judge_config_history is
  'Append-only history of an org''s judge keys and active model: actor, action, provider, model and key fingerprint, never the key. Written by triggers on org_judge_keys and org_judge_configs. Service role reads and inserts only.';

create or replace function public.judge_config_actor(p_updated_by uuid)
returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  header text := nullif(current_setting('request.headers', true), '')::json ->> 'x-judge-actor';
begin
  if header ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return header::uuid;
  end if;
  return p_updated_by;
end
$$;

revoke all on function public.judge_config_actor(uuid) from public, anon, authenticated;

create or replace function public.org_judge_keys_record_history()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  org uuid := case when tg_op = 'DELETE' then old.organization_id else new.organization_id end;
begin
  -- An org being deleted cascades here too; its history goes with it.
  if not exists (select 1 from public.organizations o where o.id = org) then
    return null;
  end if;
  if tg_op = 'DELETE' then
    insert into public.org_judge_config_history (organization_id, actor, action, provider, key_fingerprint)
    values (old.organization_id, public.judge_config_actor(null), 'key_removed', old.provider, old.key_fingerprint);
  else
    insert into public.org_judge_config_history (organization_id, actor, action, provider, key_fingerprint)
    values (new.organization_id, public.judge_config_actor(new.updated_by),
      case when tg_op = 'INSERT' then 'key_stored' else 'key_replaced' end, new.provider, new.key_fingerprint);
  end if;
  return null;
end
$$;

revoke all on function public.org_judge_keys_record_history() from public, anon, authenticated;

drop trigger if exists org_judge_keys_record_history on public.org_judge_keys;
drop trigger if exists org_judge_keys_record_history_update on public.org_judge_keys;
create trigger org_judge_keys_record_history
  after insert or delete on public.org_judge_keys
  for each row execute function public.org_judge_keys_record_history();
-- Only a new key is a change: an update that leaves the key alone, such as a rejection time, is not.
create trigger org_judge_keys_record_history_update
  after update on public.org_judge_keys
  for each row
  when (old.provider_config_id is distinct from new.provider_config_id)
  execute function public.org_judge_keys_record_history();

create or replace function public.org_judge_configs_record_history()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  org uuid := case when tg_op = 'DELETE' then old.organization_id else new.organization_id end;
begin
  if not exists (select 1 from public.organizations o where o.id = org) then
    return null;
  end if;
  if tg_op = 'DELETE' then
    insert into public.org_judge_config_history (organization_id, actor, action, provider, model)
    values (old.organization_id, public.judge_config_actor(null), 'model_cleared', old.provider, old.model);
  else
    insert into public.org_judge_config_history (organization_id, actor, action, provider, model, key_fingerprint)
    values (new.organization_id, public.judge_config_actor(new.updated_by), 'model_set', new.provider, new.model,
      (select k.key_fingerprint from public.org_judge_keys k where k.organization_id = new.organization_id and k.provider = new.provider));
  end if;
  return null;
end
$$;

revoke all on function public.org_judge_configs_record_history() from public, anon, authenticated;

drop trigger if exists org_judge_configs_record_history on public.org_judge_configs;
drop trigger if exists org_judge_configs_record_history_update on public.org_judge_configs;
create trigger org_judge_configs_record_history
  after insert or delete on public.org_judge_configs
  for each row execute function public.org_judge_configs_record_history();
-- A save that names the model already active changes nothing and records nothing.
create trigger org_judge_configs_record_history_update
  after update on public.org_judge_configs
  for each row
  when (old.provider is distinct from new.provider or old.model is distinct from new.model)
  execute function public.org_judge_configs_record_history();
