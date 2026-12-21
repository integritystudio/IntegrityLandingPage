\set ON_ERROR_STOP on

-- Assertions for 20261221000000_judge_org_unset_reason.sql. Run via ./run.sh.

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
create or replace function public.unset_row(org uuid) returns text
language sql as $$
  select coalesce((select reason from public.judge_org_unset_reason(org)), 'no row')
$$;
grant execute on function public.unset_row(uuid) to judge_reader;

\set org_a '''00000000-0000-0000-0000-00000000000a'''
\set org_b '''00000000-0000-0000-0000-00000000000b'''
\set org_c '''00000000-0000-0000-0000-00000000000c'''

-- U1 each starting state
select assert_eq('U1a an org with an active judge has no reason', unset_row(:org_a), 'no row');
select assert_eq('U1b an org with no key and no judge never set one', unset_row(:org_b), 'never_set');
select assert_eq('U1c an org with a key and no judge chose no model', unset_row(:org_c), 'model_not_chosen');

-- U2 removing the selection, the key kept
delete from public.org_judge_configs where organization_id = :org_a;
select assert_eq('U2 a removed selection with its key kept is configuration_removed', unset_row(:org_a), 'configuration_removed');

-- U3 a new selection clears it
insert into public.org_judge_configs (organization_id, provider, model) values (:org_a, 'anthropic', 'claude-haiku-5-5');
select assert_eq('U3a a new selection has no reason', unset_row(:org_a), 'no row');
select assert_eq('U3b and its removal record is gone',
  (select count(*)::text from public.org_judge_config_removals where organization_id = :org_a), '0');

-- U4 deleting the active key deletes the selection by cascade
delete from public.org_judge_keys where organization_id = :org_a and provider = 'anthropic';
select assert_eq('U4 a deleted active key is api_key_missing', unset_row(:org_a), 'api_key_missing');

-- U5 a later key, no model: the removal still says why the judge went
insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id) values (:org_a, 'openai', 'org-a-openai', 'cfg-a-openai');
select assert_eq('U5 the last removal outranks keys held since', unset_row(:org_a), 'api_key_missing');

-- U6 deleting an org with a key and a selection leaves no removal row and no error
insert into public.org_judge_configs (organization_id, provider, model) values (:org_c, 'openai', 'gpt-5.1');
delete from public.organizations where id = :org_c;
select assert_eq('U6 a deleted org keeps no removal record',
  (select count(*)::text from public.org_judge_config_removals where organization_id = :org_c), '0');

-- U7 who may call
begin;
set local role judge_reader;
select assert_role('judge_reader');
select assert_eq('U7a judge_reader reads the reason', unset_row(:org_b), 'never_set');
select assert_refused('U7b judge_reader reads no removals table', 'select * from public.org_judge_config_removals', '42501');
rollback;

begin;
set local role anon;
select assert_role('anon');
select assert_refused('U7c anon cannot call it', 'select * from public.judge_org_unset_reason(''00000000-0000-0000-0000-00000000000b'')', '42501');
rollback;

begin;
set local role authenticated;
select assert_role('authenticated');
select assert_refused('U7d authenticated cannot call it', 'select * from public.judge_org_unset_reason(''00000000-0000-0000-0000-00000000000b'')', '42501');
rollback;
