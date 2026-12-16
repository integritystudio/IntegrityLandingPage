\set ON_ERROR_STOP on

-- Assertions for 20261216000000_org_judge_configs_grok.sql. Run via ./run.sh.

create or replace function public.assert_eq(label text, actual text, expected text) returns void
language plpgsql as $$
begin
  if actual is distinct from expected then
    raise exception 'FAIL %: got % expected %', label, coalesce(actual, 'NULL'), coalesce(expected, 'NULL');
  end if;
  raise notice 'PASS %', label;
end $$;

-- Passes only if `stmt` is refused by a check constraint (23514).
create or replace function public.assert_check_refuses(label text, stmt text) returns void
language plpgsql as $$
begin
  execute stmt;
  raise exception 'FAIL %: accepted', label;
exception when check_violation then
  raise notice 'PASS %', label;
end $$;

create or replace function public.judge_row(p_org text, p_provider text) returns text
language sql as $$
  select format(
    'insert into public.org_judge_configs (organization_id, provider, model, byok_alias, provider_config_id) values (%L, %L, %L, %L, %L)',
    p_org, p_provider, 'grok-4.6', 'org-probe', 'cfg-probe')
$$;

-- G1 each AI Gateway slug an org may name is accepted
do $$ begin execute public.judge_row('00000000-0000-0000-0000-00000000000a', 'grok'); end $$;
do $$ begin execute public.judge_row('00000000-0000-0000-0000-00000000000b', 'anthropic'); end $$;
do $$ begin execute public.judge_row('00000000-0000-0000-0000-00000000000c', 'openai'); end $$;
select assert_eq('G1 grok, anthropic and openai rows stored',
  (select string_agg(provider, ',' order by provider) from public.org_judge_configs), 'anthropic,grok,openai');

-- G2 judge_org_config hands the judge an xAI org's provider as the gateway slug
select assert_eq('G2 judge_org_config reads grok',
  (select provider from public.judge_org_config('00000000-0000-0000-0000-00000000000a')), 'grok');

-- G3 any other provider is still refused: the judge-provider vendor id `x_ai` and the bare `xai` included
delete from public.org_judge_configs where organization_id = '00000000-0000-0000-0000-00000000000a';
select assert_check_refuses('G3a xai refused', public.judge_row('00000000-0000-0000-0000-00000000000a', 'xai'));
select assert_check_refuses('G3b x_ai refused', public.judge_row('00000000-0000-0000-0000-00000000000a', 'x_ai'));
select assert_check_refuses('G3c an unknown provider refused', public.judge_row('00000000-0000-0000-0000-00000000000a', 'mistral'));

-- G4 re-applying the migration leaves one provider check, still accepting grok
\ir ../../migrations/20261216000000_org_judge_configs_grok.sql
select assert_eq('G4a one provider check after re-apply',
  (select count(*)::text from pg_constraint where conrelid = 'public.org_judge_configs'::regclass and conname = 'org_judge_configs_provider_check'), '1');
do $$ begin execute public.judge_row('00000000-0000-0000-0000-00000000000a', 'grok'); end $$;
select assert_eq('G4b grok accepted after re-apply',
  (select provider from public.org_judge_configs where organization_id = '00000000-0000-0000-0000-00000000000a'), 'grok');
