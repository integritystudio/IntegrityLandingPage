\set ON_ERROR_STOP on

-- Assertions for 20261221010000_org_judge_settings.sql. Run via ./run.sh.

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

create or replace function public.private_row(org uuid) returns text
language sql as $$
  select coalesce((select prompts_private::text from public.judge_org_prompts_private(org)), 'no row')
$$;
grant execute on function public.private_row(uuid) to judge_reader;

\set org_a '''00000000-0000-0000-0000-00000000000a'''
\set org_b '''00000000-0000-0000-0000-00000000000b'''
\set org_c '''00000000-0000-0000-0000-00000000000c'''

-- S1 no row reads as public
select assert_eq('S1 an org that never set it is public', private_row(:org_b), 'false');

-- S2 set and unset
insert into public.org_judge_settings (organization_id, prompts_private) values (:org_a, true);
select assert_eq('S2a an org that set it is private', private_row(:org_a), 'true');
update public.org_judge_settings set prompts_private = false where organization_id = :org_a;
select assert_eq('S2b and public again once unset', private_row(:org_a), 'false');

-- S3 an org's deletion takes its settings
insert into public.org_judge_settings (organization_id, prompts_private) values (:org_c, true);
delete from public.organizations where id = :org_c;
select assert_eq('S3 a deleted org keeps no settings', (select count(*)::text from public.org_judge_settings where organization_id = :org_c), '0');

-- S4 who may call and read
begin;
set local role judge_reader;
select assert_role('judge_reader');
select assert_eq('S4a judge_reader reads the setting', private_row(:org_a), 'false');
select assert_refused('S4b judge_reader reads no settings table', 'select * from public.org_judge_settings', '42501');
rollback;

begin;
set local role anon;
select assert_role('anon');
select assert_refused('S4c anon cannot call it', 'select * from public.judge_org_prompts_private(''00000000-0000-0000-0000-00000000000a'')', '42501');
rollback;

begin;
set local role authenticated;
select assert_role('authenticated');
select assert_refused('S4d authenticated cannot call it', 'select * from public.judge_org_prompts_private(''00000000-0000-0000-0000-00000000000a'')', '42501');
select assert_refused('S4e authenticated cannot write settings', 'insert into public.org_judge_settings (organization_id, prompts_private) values (''00000000-0000-0000-0000-00000000000a'', true)', '42501');
rollback;
