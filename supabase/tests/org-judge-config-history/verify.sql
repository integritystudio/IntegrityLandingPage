\set ON_ERROR_STOP on

-- Assertions for 20261221020000_org_judge_config_history.sql. Run via ./run.sh.

create or replace function public.assert_role(expected text) returns void
language plpgsql as $$
begin
  if current_user <> expected then
    raise exception 'HARNESS BROKEN: current_user=% expected=%', current_user, expected;
  end if;
end $$;

create or replace function public.assert_eq(label text, actual text, expected text) returns void
language plpgsql as $$
begin
  if actual is distinct from expected then
    raise exception 'FAIL %: got % expected %', label, coalesce(actual, 'NULL'), coalesce(expected, 'NULL');
  end if;
  raise notice 'PASS %', label;
end $$;

create or replace function public.assert_refused(label text, stmt text, code text) returns void
language plpgsql as $$
begin
  execute stmt;
  raise exception 'FAIL %: accepted', label;
exception when others then
  if sqlstate <> code then
    raise exception 'FAIL %: refused with % (%), expected %', label, sqlstate, sqlerrm, code;
  end if;
  raise notice 'PASS %', label;
end $$;

grant execute on function public.assert_role(text), public.assert_eq(text, text, text), public.assert_refused(text, text, text)
  to judge_reader, anon, authenticated, service_role;

-- What the judge route reads for an org, as one line.

-- One line per history row of an org, oldest first: action, provider, model, actor's last digit, fingerprint's last two characters.
create or replace function public.history_of(org uuid) returns text
language sql as $$
  select coalesce(string_agg(concat_ws(':', h.action, h.provider, coalesce(h.model, '-'), coalesce(right(h.actor::text, 1), '-'), coalesce(right(h.key_fingerprint, 2), '-')), ' | ' order by h.id), 'none')
  from public.org_judge_config_history h where h.organization_id = org
$$;

-- What PostgREST sets for a request carrying `x-judge-actor`.
create or replace function public.as_actor(actor text) returns void
language sql as $$
  select set_config('request.headers', json_build_object('x-judge-actor', actor)::text, true)
$$;

\set org_a '''00000000-0000-0000-0000-00000000000a'''
\set org_c '''00000000-0000-0000-0000-00000000000c'''
\set fp_1 '''sha256:1111111111111111111111111111111111111111111111111111111111111111'''
\set fp_2 '''sha256:2222222222222222222222222222222222222222222222222222222222222222'''

-- H1 a key stored, then a model chosen, by user 1 through updated_by (no header)
begin;
insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id, key_fingerprint, updated_by)
  values (:org_a, 'openai', 'org-a-openai-1', 'cfg-a-openai-1', :fp_1, '00000000-0000-0000-0000-000000000001');
insert into public.org_judge_configs (organization_id, provider, model, updated_by)
  values (:org_a, 'openai', 'gpt-5.1', '00000000-0000-0000-0000-000000000001');
commit;
select assert_eq('H1 a stored key and a chosen model', history_of(:org_a), 'key_stored:openai:-:1:11 | model_set:openai:gpt-5.1:1:11');

-- H2 the header outranks updated_by
begin;
select as_actor('00000000-0000-0000-0000-000000000004');
update public.org_judge_keys set byok_alias = 'org-a-openai-2', provider_config_id = 'cfg-a-openai-2', key_fingerprint = :fp_2, updated_by = '00000000-0000-0000-0000-000000000001'
  where organization_id = :org_a and provider = 'openai';
commit;
select assert_eq('H2 a replaced key names the header''s actor', history_of(:org_a),
  'key_stored:openai:-:1:11 | model_set:openai:gpt-5.1:1:11 | key_replaced:openai:-:4:22');

-- H3 an update that keeps the key, and a save of the active model, record nothing
update public.org_judge_keys set key_preview = 'abcd' where organization_id = :org_a and provider = 'openai';
insert into public.org_judge_configs (organization_id, provider, model, updated_by)
  values (:org_a, 'openai', 'gpt-5.1', '00000000-0000-0000-0000-000000000004')
  on conflict (organization_id) do update set provider = excluded.provider, model = excluded.model, updated_by = excluded.updated_by;
select assert_eq('H3 no row for a change that is not one',
  (select count(*)::text from public.org_judge_config_history where organization_id = :org_a), '3');

-- H4 a new model through the receiver's upsert
begin;
select as_actor('00000000-0000-0000-0000-000000000004');
insert into public.org_judge_configs (organization_id, provider, model, updated_by)
  values (:org_a, 'openai', 'gpt-5.1-mini', '00000000-0000-0000-0000-000000000004')
  on conflict (organization_id) do update set provider = excluded.provider, model = excluded.model, updated_by = excluded.updated_by;
commit;
select assert_eq('H4 a new model is model_set with the key''s fingerprint',
  (select h.action || ':' || h.model || ':' || right(h.key_fingerprint, 2) from public.org_judge_config_history h where h.organization_id = :org_a order by h.id desc limit 1),
  'model_set:gpt-5.1-mini:22');

-- H5 deleting the active key: the key's removal and the selection's, both by the header's actor
begin;
select as_actor('00000000-0000-0000-0000-000000000001');
delete from public.org_judge_keys where organization_id = :org_a and provider = 'openai';
commit;
select assert_eq('H5 a deleted active key records both removals',
  (select string_agg(h.action || ':' || right(h.actor::text, 1), ',' order by h.id) from public.org_judge_config_history h where h.organization_id = :org_a and h.id > 4),
  'key_removed:1,model_cleared:1');

-- H6 a delete with no header records no actor; a malformed header is no actor either
insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id) values (:org_a, 'grok', 'org-a-grok', 'cfg-a-grok');
begin;
select as_actor('not-a-uuid');
delete from public.org_judge_keys where organization_id = :org_a and provider = 'grok';
commit;
select assert_eq('H6 a removal with no valid actor has none',
  (select coalesce(h.actor::text, 'none') from public.org_judge_config_history h where h.organization_id = :org_a order by h.id desc limit 1), 'none');

-- H7 a change and its history roll back together
begin;
insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id) values (:org_a, 'anthropic', 'org-a-anthropic', 'cfg-a-anthropic');
rollback;
select assert_eq('H7 a rolled-back change leaves no history',
  (select count(*)::text from public.org_judge_config_history where organization_id = :org_a and provider = 'anthropic'), '0');

-- H8 deleting an org with a key and a judge raises nothing and leaves no history
insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id) values (:org_c, 'openai', 'org-c-openai', 'cfg-c-openai');
insert into public.org_judge_configs (organization_id, provider, model) values (:org_c, 'openai', 'gpt-5.1');
delete from public.organizations where id = :org_c;
select assert_eq('H8 a deleted org keeps no history',
  (select count(*)::text from public.org_judge_config_history where organization_id = :org_c), '0');

-- H9 append-only, and closed to the API roles
begin;
set local role service_role;
select assert_role('service_role');
select assert_refused('H9a the service role cannot edit history', 'update public.org_judge_config_history set actor = null', '42501');
select assert_refused('H9b the service role cannot delete history', 'delete from public.org_judge_config_history', '42501');
select assert_eq('H9c the service role reads history', (select (count(*) > 0)::text from public.org_judge_config_history), 'true');
rollback;

begin;
set local role authenticated;
select assert_role('authenticated');
select assert_refused('H9d authenticated reads no history', 'select * from public.org_judge_config_history', '42501');
rollback;

begin;
set local role judge_reader;
select assert_role('judge_reader');
select assert_refused('H9e judge_reader reads no history', 'select * from public.org_judge_config_history', '42501');
rollback;

-- H10 re-applying changes nothing already recorded
create temporary table history_before as select count(*) as n from public.org_judge_config_history;
\ir ../../migrations/20261221020000_org_judge_config_history.sql
select assert_eq('H10 re-applying keeps every row',
  (select count(*)::text from public.org_judge_config_history), (select n::text from history_before));
