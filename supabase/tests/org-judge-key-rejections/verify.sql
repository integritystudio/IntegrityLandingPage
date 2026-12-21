\set ON_ERROR_STOP on

-- Assertions for 20261221030000_org_judge_key_rejections.sql. Run via ./run.sh.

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

create or replace function public.rejected(org uuid, prov text) returns text
language sql as $$
  select coalesce((select (k.last_rejected_at is not null)::text from public.org_judge_keys k where k.organization_id = org and k.provider = prov), 'no key')
$$;

\set org_a '''00000000-0000-0000-0000-00000000000a'''

-- R1 a new column, null until a refusal
select assert_eq('R1 a stored key starts unrejected', rejected(:org_a, 'openai'), 'false');

-- R2 judge_reader marks the key it was refused under, and only it
begin;
set local role judge_reader;
select assert_role('judge_reader');
select public.judge_org_key_rejected(:org_a, 'openai', 'org-a-openai-1');
commit;
select assert_eq('R2a the refused key is marked', rejected(:org_a, 'openai'), 'true');
select assert_eq('R2b another provider''s key is not', rejected(:org_a, 'grok'), 'false');

-- R3 a refusal under an alias the org no longer stores marks nothing
update public.org_judge_keys set last_rejected_at = null where organization_id = :org_a and provider = 'grok';
select public.judge_org_key_rejected(:org_a, 'grok', 'org-a-grok-old');
select assert_eq('R3 a retired alias marks nothing', rejected(:org_a, 'grok'), 'false');

-- R4 a new key clears the mark; an update that keeps the key does not
update public.org_judge_keys set key_preview = 'wxyz' where organization_id = :org_a and provider = 'openai';
select assert_eq('R4a a kept key keeps its mark', rejected(:org_a, 'openai'), 'true');
update public.org_judge_keys set byok_alias = 'org-a-openai-2', provider_config_id = 'cfg-a-openai-2' where organization_id = :org_a and provider = 'openai';
select assert_eq('R4b a new key starts unrejected', rejected(:org_a, 'openai'), 'false');

-- R5 judge_reader writes nothing else
begin;
set local role judge_reader;
select assert_role('judge_reader');
select assert_refused('R5a judge_reader cannot update keys directly', 'update public.org_judge_keys set last_rejected_at = now()', '42501');
select assert_refused('R5b judge_reader reads no key table', 'select * from public.org_judge_keys', '42501');
rollback;

-- R6 the API roles cannot call it
begin;
set local role anon;
select assert_role('anon');
select assert_refused('R6a anon cannot call it', 'select public.judge_org_key_rejected(''00000000-0000-0000-0000-00000000000a'', ''openai'', ''org-a-openai-2'')', '42501');
rollback;

begin;
set local role authenticated;
select assert_role('authenticated');
select assert_refused('R6b authenticated cannot call it', 'select public.judge_org_key_rejected(''00000000-0000-0000-0000-00000000000a'', ''openai'', ''org-a-openai-2'')', '42501');
rollback;

-- R7 re-applying keeps every mark
select public.judge_org_key_rejected(:org_a, 'openai', 'org-a-openai-2');
\ir ../../migrations/20261221030000_org_judge_key_rejections.sql
select assert_eq('R7 re-applying keeps a mark', rejected(:org_a, 'openai'), 'true');
