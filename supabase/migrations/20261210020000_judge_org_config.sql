-- Lets observability-toolkit's hosted judge (services/obtool-judge) read the judge an org named
-- for itself, so a Claude call can be made with the org's own Anthropic key and billed to it
-- (observability-toolkit docs/roadmap/judge-model-tiers.md, Phase 4; src/org-key.ts there).
--
-- The judge reads three columns of org_judge_configs (20261122000000): the provider, the
-- model, and the AI Gateway BYOK alias that names the key. The key itself is not in this
-- database. judge_reader (20261209000000) gets EXECUTE on this function and still no table
-- grant, so a leaked reader credential reveals an org's provider, model and alias, and cannot
-- read key_preview, provider_config_id or any other table. An alias is useless without the
-- gateway's own token.
--
-- No row comes back for an org that named no judge. The judge treats that as "no key of its
-- own", and treats a lookup it cannot make as a refusal, never as "none".

create or replace function public.judge_org_config(p_org_id uuid)
returns table (provider text, model text, byok_alias text)
language sql
stable
security definer
set search_path = ''
as $$
  select c.provider, c.model, c.byok_alias
  from public.org_judge_configs c
  where c.organization_id = p_org_id
$$;

-- As judge_org_plan: hosted default privileges grant EXECUTE to anon, authenticated and
-- service_role on top of PUBLIC, and without the revoke anyone holding the publishable key
-- could read any org's alias.
revoke all on function public.judge_org_config(uuid) from public, anon, authenticated;
grant execute on function public.judge_org_config(uuid) to judge_reader;

comment on function public.judge_org_config(uuid) is
  'The provider, model and AI Gateway BYOK alias an org named as its judge, for observability-toolkit''s hosted judge. Callable by judge_reader and service_role only.';
