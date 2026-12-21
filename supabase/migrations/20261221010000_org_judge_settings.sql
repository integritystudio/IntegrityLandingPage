-- Per-org judge settings, first of them whether the judge prompts are private (observability-toolkit
-- docs/roadmap/judge-byok-route.md § Key and prompt handling rules; decided 2026-12-17: public by
-- default, configurable; decided 2026-12-21: stored per org, set by any member of the org from the
-- dashboard's org admin page).
--
-- A call on an org's own key sends the judge prompt to the org's vendor account, where the org can
-- read it. So while an org's prompts are private, observability-toolkit's judge route refuses its
-- own-key calls (judge_byok_prompts_private) rather than send them; nothing falls back to the
-- platform's key.
--
--   - org_judge_settings: one row per org that changed a setting; no row reads as every default.
--     Written by the dashboard Worker with the service role.
--   - judge_org_prompts_private(org): one row, true or false, for judge_reader.
--
-- Safe to re-apply.

create table if not exists public.org_judge_settings (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  prompts_private boolean not null default false,
  updated_by uuid references public.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

alter table public.org_judge_settings enable row level security;
revoke all on table public.org_judge_settings from anon, authenticated;
grant select, insert, update, delete on table public.org_judge_settings to service_role;

comment on table public.org_judge_settings is
  'Per-org judge settings: prompts_private (default false) keeps the judge prompts off the org''s own vendor key. Service role only.';

create or replace function public.judge_org_prompts_private(p_org_id uuid)
returns table (prompts_private boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select s.prompts_private from public.org_judge_settings s where s.organization_id = p_org_id), false)
$$;

revoke all on function public.judge_org_prompts_private(uuid) from public, anon, authenticated;
grant execute on function public.judge_org_prompts_private(uuid) to judge_reader;

comment on function public.judge_org_prompts_private(uuid) is
  'Whether an org''s judge prompts are private (false when it never set it), for observability-toolkit''s hosted judge. Callable by judge_reader and service_role only.';
