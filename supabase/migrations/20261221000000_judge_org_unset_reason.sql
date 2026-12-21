-- Why an org has no active judge (observability-toolkit docs/BACKLOG.md
-- JUDGE-ORG-SKIP-REASONS-UNREACHABLE; Q2 in docs/roadmap/judge-byok-route.md).
--
-- An org without an org_judge_configs row was never told apart: it never set a judge, it holds
-- keys but chose no model, it removed its judge, or it deleted the active provider's key (which
-- deletes the selection through org_judge_configs_active_key_fkey's ON DELETE CASCADE). The
-- judge Workflow skips each one, and its report and logs should say which.
--
--   - org_judge_config_removals: the last removal of an org's active selection, and its kind:
--     'api_key_missing' when the provider's key went with it (the cascade), else
--     'configuration_removed'. A new selection clears it.
--   - judge_org_unset_reason(org): one of 'never_set', 'model_not_chosen',
--     'configuration_removed', 'api_key_missing'; no row while the org has an active selection.
--
-- Safe to re-apply: the table is created if absent, functions replaced, triggers dropped and added.

create table if not exists public.org_judge_config_removals (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  reason text not null constraint org_judge_config_removals_reason_check check (reason in ('configuration_removed', 'api_key_missing')),
  removed_at timestamptz not null default now()
);

alter table public.org_judge_config_removals enable row level security;
revoke all on table public.org_judge_config_removals from anon, authenticated;
grant select, insert, update, delete on table public.org_judge_config_removals to service_role;

comment on table public.org_judge_config_removals is
  'Why an org''s active judge selection was last removed: configuration_removed, or api_key_missing when its key was deleted. Cleared by a new selection. Service role only.';

create or replace function public.org_judge_configs_record_removal()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    -- An org being deleted cascades here too; it keeps no record.
    if not exists (select 1 from public.organizations o where o.id = old.organization_id) then
      return null;
    end if;
    insert into public.org_judge_config_removals as r (organization_id, reason, removed_at)
    values (
      old.organization_id,
      case when exists (
        select 1 from public.org_judge_keys k where k.organization_id = old.organization_id and k.provider = old.provider
      ) then 'configuration_removed' else 'api_key_missing' end,
      now()
    )
    on conflict (organization_id) do update set reason = excluded.reason, removed_at = excluded.removed_at;
    return null;
  end if;
  delete from public.org_judge_config_removals r where r.organization_id = new.organization_id;
  return null;
end
$$;

revoke all on function public.org_judge_configs_record_removal() from public, anon, authenticated;

drop trigger if exists org_judge_configs_record_removal on public.org_judge_configs;
create trigger org_judge_configs_record_removal
  after insert or delete on public.org_judge_configs
  for each row execute function public.org_judge_configs_record_removal();

create or replace function public.judge_org_unset_reason(p_org_id uuid)
returns table (reason text)
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when r.reason is not null then r.reason
    when exists (select 1 from public.org_judge_keys k where k.organization_id = p_org_id) then 'model_not_chosen'
    else 'never_set'
  end
  from (select 1) as one
  left join public.org_judge_config_removals r on r.organization_id = p_org_id
  where not exists (select 1 from public.org_judge_configs c where c.organization_id = p_org_id)
$$;

revoke all on function public.judge_org_unset_reason(uuid) from public, anon, authenticated;
grant execute on function public.judge_org_unset_reason(uuid) to judge_reader;

comment on function public.judge_org_unset_reason(uuid) is
  'Why an org has no active judge: never_set, model_not_chosen, configuration_removed or api_key_missing; no row while it has one. For observability-toolkit''s hosted judge. Callable by judge_reader and service_role only.';
