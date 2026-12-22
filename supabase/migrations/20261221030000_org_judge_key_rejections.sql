-- When a vendor last refused an org's stored judge key (observability-toolkit
-- docs/roadmap/judge-byok-route.md, design review finding 6, accepted 2026-12-17).
--
-- A refused key reached Sentry, OTel and the judge run report, none of which the org's owner
-- reads. The judge now marks the key when its vendor answers 401 or 403, and the receiver answers
-- the time from GET /v1/org-judge-config, for the dashboard and `obtool org-judge show`.
--
--   - org_judge_keys.last_rejected_at: null until a refusal; a trigger clears it when the row
--     takes a new key (a new provider_config_id).
--   - judge_org_key_rejected(org, provider, alias): sets it to now() on the key stored under that
--     alias only, so a refusal of a key already replaced never marks its successor. For
--     judge_reader: its one write, and to this column alone.
--
-- Safe to re-apply.

alter table public.org_judge_keys add column if not exists last_rejected_at timestamptz;

comment on column public.org_judge_keys.last_rejected_at is
  'When the vendor last refused this key (401 or 403) on a judge call; null when it never has. Set by judge_org_key_rejected.';

create or replace function public.judge_org_key_rejected(p_org_id uuid, p_provider text, p_byok_alias text)
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  update public.org_judge_keys k
  set last_rejected_at = now()
  where k.organization_id = p_org_id and k.provider = p_provider and k.byok_alias = p_byok_alias
$$;

create or replace function public.org_judge_keys_reset_rejection()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.last_rejected_at := null;
  return new;
end
$$;

revoke all on function public.org_judge_keys_reset_rejection() from public, anon, authenticated;

drop trigger if exists org_judge_keys_reset_rejection on public.org_judge_keys;
create trigger org_judge_keys_reset_rejection
  before update on public.org_judge_keys
  for each row
  when (old.provider_config_id is distinct from new.provider_config_id)
  execute function public.org_judge_keys_reset_rejection();

revoke all on function public.judge_org_key_rejected(uuid, text, text) from public, anon, authenticated;
grant execute on function public.judge_org_key_rejected(uuid, text, text) to judge_reader;

comment on function public.judge_org_key_rejected(uuid, text, text) is
  'Records that the vendor refused the key an org stores under this alias. For observability-toolkit''s hosted judge. Callable by judge_reader and service_role only.';
