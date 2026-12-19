\set ON_ERROR_STOP on

-- Assertions for 20261217000000_org_judge_keys.sql (expand) and, from K11 on,
-- 20261217010000_org_judge_configs_drop_key_columns.sql (contract). Run via ./run.sh.
-- Caller tests run in begin/rollback under SET LOCAL ROLE, and assert_role() raises if the
-- switch did not take, so a test cannot pass as the owner (README traps 1 and 2).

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

-- Passes only if `stmt` fails with the SQLSTATE `code`.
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
create or replace function public.judge_row(org uuid) returns text
language sql as $$
  select coalesce((select provider || '/' || model || '/' || byok_alias from public.judge_org_config(org)), 'no row')
$$;
create or replace function public.key_row(org uuid, provider text) returns text
language sql as $$
  select coalesce((select k.provider || '/' || k.byok_alias from public.judge_org_key(org, provider) k), 'no row')
$$;
grant execute on function public.judge_row(uuid), public.key_row(uuid, text) to judge_reader;

-- The org ids, for readability.
\set org_a '''00000000-0000-0000-0000-00000000000a'''
\set org_b '''00000000-0000-0000-0000-00000000000b'''
\set org_c '''00000000-0000-0000-0000-00000000000c'''

-- K1 every existing config is backfilled as its provider's key, preview kept, no fingerprint
select assert_eq('K1a one key per existing config',
  (select string_agg(organization_id::text || ':' || provider || ':' || byok_alias || ':' || provider_config_id, ', ' order by organization_id)
     from public.org_judge_keys),
  '00000000-0000-0000-0000-00000000000a:anthropic:org-a-anthropic:cfg-a-anthropic, '
  || '00000000-0000-0000-0000-00000000000b:grok:org-b-grok:cfg-b-grok, '
  || '00000000-0000-0000-0000-00000000000c:openai:org-c-openai:cfg-c-openai');
select assert_eq('K1b previews and writer carried over',
  (select string_agg(coalesce(key_preview, 'null') || '/' || coalesce(updated_by::text, 'null'), ', ' order by organization_id) from public.org_judge_keys),
  'sk-...a/00000000-0000-0000-0000-000000000001, xai...b/null, null/null');
select assert_eq('K1c no fingerprint is invented',
  (select count(*)::text from public.org_judge_keys where key_fingerprint is not null), '0');

-- K2 the judge route reads the same judge as before, through the join
select assert_eq('K2a anthropic org', judge_row(:org_a), 'anthropic/claude-haiku-5-5/org-a-anthropic');
select assert_eq('K2b xAI org keeps the gateway slug', judge_row(:org_b), 'grok/grok-4.6/org-b-grok');
select assert_eq('K2c unknown org has no row', judge_row('00000000-0000-0000-0000-0000000000ff'), 'no row');

-- K3 a second provider's key sits beside the first; an org can activate only a provider it holds a key for
insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id, key_preview, key_fingerprint)
  values (:org_a, 'openai', 'org-a-openai', 'cfg-a-openai', '0123', 'sha256:' || repeat('a', 64));
select assert_eq('K3a two keys for org a', (select count(*)::text from public.org_judge_keys where organization_id = :org_a), '2');
select assert_refused('K3b activating a provider with no key is refused',
  format('update public.org_judge_configs set provider = %L, model = %L where organization_id = %L', 'grok', 'grok-4.6', :org_a), '23503');
update public.org_judge_configs set provider = 'openai', model = 'gpt-5.1' where organization_id = :org_a;
select assert_eq('K3c switching to a stored provider reads its key', judge_row(:org_a), 'openai/gpt-5.1/org-a-openai');
select assert_eq('K3d the previous provider''s key is kept', (select byok_alias from public.org_judge_keys where organization_id = :org_a and provider = 'anthropic'), 'org-a-anthropic');

-- K4 judge_org_key reads a stored key whether or not it is the active one (design review finding 3)
select assert_eq('K4a the non-active key', key_row(:org_a, 'anthropic'), 'anthropic/org-a-anthropic');
select assert_eq('K4b the active key', key_row(:org_a, 'openai'), 'openai/org-a-openai');
select assert_eq('K4c a provider with no key', key_row(:org_a, 'grok'), 'no row');
select assert_eq('K4d another org''s key is not read', key_row(:org_c, 'anthropic'), 'no row');

-- K5 deleting a key that is not active leaves the selection; deleting the active one clears it (cascade)
begin;
delete from public.org_judge_keys where organization_id = :org_a and provider = 'anthropic';
select assert_eq('K5a a non-active key delete leaves the judge', judge_row(:org_a), 'openai/gpt-5.1/org-a-openai');
rollback;
delete from public.org_judge_keys where organization_id = :org_a and provider = 'openai';
select assert_eq('K5b the active key delete clears the selection',
  (select count(*)::text from public.org_judge_configs where organization_id = :org_a), '0');
select assert_eq('K5c no judge, and no fallback to the other key', judge_row(:org_a), 'no row');
select assert_eq('K5d the other key stays', key_row(:org_a, 'anthropic'), 'anthropic/org-a-anthropic');
select assert_eq('K5e deleting an org drops its keys',
  (select confdeltype::text from pg_constraint where conrelid = 'public.org_judge_keys'::regclass and contype = 'f' and confrelid = 'public.organizations'::regclass), 'c');

-- K6 the table's own checks
select assert_refused('K6a the vendor id x_ai is not a provider',
  format('insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id) values (%L, %L, %L, %L)', :org_c, 'x_ai', 'org-c-x', 'cfg-c-x'), '23514');
select assert_refused('K6b a fingerprint must be sha256: and 64 hex',
  format('insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id, key_fingerprint) values (%L, %L, %L, %L, %L)', :org_c, 'anthropic', 'org-c-a', 'cfg-c-a', 'sk-ant-raw-key'), '23514');
select assert_refused('K6c a second key for the same provider',
  format('insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id) values (%L, %L, %L, %L)', :org_c, 'openai', 'org-c-2', 'cfg-c-2'), '23505');
select assert_refused('K6d one gateway config is one key',
  format('insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id) values (%L, %L, %L, %L)', :org_c, 'anthropic', 'org-c-3', 'cfg-b-grok'), '23505');

-- K7 the key table is the service role's alone; the reader gets the two functions and no table
select assert_eq('K7a RLS on', (select relrowsecurity::text from pg_class where oid = 'public.org_judge_keys'::regclass), 'true');
select assert_eq('K7b no client role holds any table privilege',
  (select string_agg(distinct grantee, ',') from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'org_judge_keys' and grantee in ('anon', 'authenticated', 'judge_reader')), null);
-- The hosted default privileges give service_role every privilege on a new table, as on
-- org_judge_configs; the receiver needs these four.
select assert_eq('K7c service_role reads and writes',
  concat_ws(',', has_table_privilege('service_role', 'public.org_judge_keys', 'select'), has_table_privilege('service_role', 'public.org_judge_keys', 'insert'),
    has_table_privilege('service_role', 'public.org_judge_keys', 'update'), has_table_privilege('service_role', 'public.org_judge_keys', 'delete')), 't,t,t,t');
select assert_eq('K7d judge_org_key: judge_reader only, beside service_role',
  concat_ws(',', has_function_privilege('judge_reader', 'public.judge_org_key(uuid, text)', 'execute'),
    has_function_privilege('anon', 'public.judge_org_key(uuid, text)', 'execute'),
    has_function_privilege('authenticated', 'public.judge_org_key(uuid, text)', 'execute'),
    has_function_privilege('public', 'public.judge_org_key(uuid, text)', 'execute')), 't,f,f,f');
select assert_eq('K7e judge_org_config keeps the same grants after the replace',
  concat_ws(',', has_function_privilege('judge_reader', 'public.judge_org_config(uuid)', 'execute'),
    has_function_privilege('anon', 'public.judge_org_config(uuid)', 'execute'),
    has_function_privilege('authenticated', 'public.judge_org_config(uuid)', 'execute')), 't,f,f');
select assert_eq('K7f both functions are security definer with an empty search_path',
  (select string_agg(proname || ':' || prosecdef || ':' || array_to_string(proconfig, ','), ' ' order by proname)
     from pg_proc where pronamespace = 'public'::regnamespace and proname in ('judge_org_config', 'judge_org_key')),
  'judge_org_config:true:search_path="" judge_org_key:true:search_path=""');

begin;
set local role judge_reader;
select assert_role('judge_reader');
select assert_eq('K7g judge_reader reads a judge', judge_row(:org_b), 'grok/grok-4.6/org-b-grok');
select assert_eq('K7h judge_reader reads a key by provider', key_row(:org_b, 'grok'), 'grok/org-b-grok');
select assert_refused('K7i judge_reader cannot read the key table', 'select count(*) from public.org_judge_keys', '42501');
rollback;

begin;
set local role authenticated;
select assert_role('authenticated');
select assert_refused('K7j a signed-in user cannot call judge_org_key',
  'select * from public.judge_org_key(''00000000-0000-0000-0000-00000000000b'', ''grok'')', '42501');
select assert_refused('K7k nor read the key table', 'select count(*) from public.org_judge_keys', '42501');
rollback;

-- K8 the window before the new receiver: the previous receiver's writes keep the key table current
-- an insert naming a key (its first save for an org) mirrors the key, so the FK accepts it
delete from public.org_judge_configs where organization_id = :org_c;
delete from public.org_judge_keys where organization_id = :org_c;
insert into public.org_judge_configs (organization_id, provider, model, byok_alias, provider_config_id, key_preview)
  values (:org_c, 'openai', 'gpt-5.1', 'org-c-new', 'cfg-c-new', 'zz');
select assert_eq('K8a a legacy insert is mirrored and read', judge_row(:org_c), 'openai/gpt-5.1/org-c-new');
-- a rotation (same provider, new alias) replaces the key row and clears any fingerprint
update public.org_judge_keys set key_fingerprint = 'sha256:' || repeat('b', 64) where organization_id = :org_c;
update public.org_judge_configs set byok_alias = 'org-c-rot', provider_config_id = 'cfg-c-rot' where organization_id = :org_c and provider_config_id = 'cfg-c-new';
select assert_eq('K8b a legacy rotation is mirrored', key_row(:org_c, 'openai'), 'openai/org-c-rot');
select assert_eq('K8c and the old key''s fingerprint does not survive it',
  (select coalesce(key_fingerprint, 'null') from public.org_judge_keys where organization_id = :org_c and provider = 'openai'), 'null');
-- a save that moves the org to another provider drops the key row of the provider it replaced,
-- whose gateway key that receiver deletes
update public.org_judge_configs set provider = 'anthropic', model = 'claude-haiku-5-5', byok_alias = 'org-c-ant', provider_config_id = 'cfg-c-ant'
  where organization_id = :org_c;
select assert_eq('K8d a legacy provider switch reads the new key', judge_row(:org_c), 'anthropic/claude-haiku-5-5/org-c-ant');
select assert_eq('K8e and keeps no row for the key it deleted',
  (select string_agg(provider, ',' order by provider) from public.org_judge_keys where organization_id = :org_c), 'anthropic');
-- the new receiver's own write, an upsert of provider and model alone, fires no mirror
insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id) values (:org_c, 'grok', 'org-c-grok', 'cfg-c-grok');
insert into public.org_judge_configs as c (organization_id, provider, model) values (:org_c, 'grok', 'grok-4.6')
  on conflict (organization_id) do update set provider = excluded.provider, model = excluded.model;
select assert_eq('K8f a selection-only upsert switches the judge', judge_row(:org_c), 'grok/grok-4.6/org-c-grok');
select assert_eq('K8g and drops no key',
  (select string_agg(provider, ',' order by provider) from public.org_judge_keys where organization_id = :org_c), 'anthropic,grok');
select assert_eq('K8h the selection may be written without the old columns',
  (select string_agg(column_name || ':' || is_nullable, ',' order by column_name) from information_schema.columns
    where table_schema = 'public' and table_name = 'org_judge_configs' and column_name in ('byok_alias', 'provider_config_id')),
  'byok_alias:YES,provider_config_id:YES');

-- K9 the mirror trigger function is no client's to execute
select assert_eq('K9 anon cannot execute the mirror function',
  has_function_privilege('anon', 'public.org_judge_configs_mirror_legacy_key()', 'execute')::text, 'false');

-- K10 re-applying the expand step changes nothing
select count(*) as keys_before from public.org_judge_keys \gset
\ir ../../migrations/20261217000000_org_judge_keys.sql
select assert_eq('K10a no key is added or changed', (select count(*)::text from public.org_judge_keys), :'keys_before');
select assert_eq('K10b one foreign key from the selection to the keys',
  (select count(*)::text from pg_constraint where conrelid = 'public.org_judge_configs'::regclass and conname = 'org_judge_configs_active_key_fkey'), '1');
select assert_eq('K10c one of each mirror trigger',
  (select count(*)::text from pg_trigger where tgrelid = 'public.org_judge_configs'::regclass and not tgisinternal), '2');
select assert_eq('K10d judges unchanged', judge_row(:org_b) || ' ; ' || judge_row(:org_c), 'grok/grok-4.6/org-b-grok ; grok/grok-4.6/org-c-grok');

-- K11 the contract step drops the moved columns and the window's triggers; the judge reads the same
\ir ../../migrations/20261217010000_org_judge_configs_drop_key_columns.sql
select assert_eq('K11a org_judge_configs keeps the selection columns only',
  (select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns
    where table_schema = 'public' and table_name = 'org_judge_configs'),
  'organization_id,provider,model,updated_by,updated_at');
select assert_eq('K11b no mirror trigger or function is left',
  (select count(*)::text from pg_trigger where tgrelid = 'public.org_judge_configs'::regclass and not tgisinternal)
  || '/' || (to_regprocedure('public.org_judge_configs_mirror_legacy_key()') is null)::text, '0/true');
select assert_eq('K11c judges unchanged', judge_row(:org_b) || ' ; ' || judge_row(:org_c), 'grok/grok-4.6/org-b-grok ; grok/grok-4.6/org-c-grok');
select assert_eq('K11d the cascade still clears a selection',
  (select confdeltype::text from pg_constraint where conname = 'org_judge_configs_active_key_fkey'), 'c');

-- K12 re-applying either step after the contract is safe and changes nothing
\ir ../../migrations/20261217000000_org_judge_keys.sql
\ir ../../migrations/20261217010000_org_judge_configs_drop_key_columns.sql
select assert_eq('K12a no column comes back',
  (select count(*)::text from information_schema.columns
    where table_schema = 'public' and table_name = 'org_judge_configs' and column_name in ('byok_alias', 'provider_config_id', 'key_preview')), '0');
select assert_eq('K12b no key is added or changed', (select count(*)::text from public.org_judge_keys), :'keys_before');
select assert_eq('K12c judges unchanged', judge_row(:org_b) || ' ; ' || judge_row(:org_c), 'grok/grok-4.6/org-b-grok ; grok/grok-4.6/org-c-grok');
