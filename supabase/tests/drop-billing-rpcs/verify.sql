\set ON_ERROR_STOP on

-- Assertions for 20261210010000_drop_unused_billing_rpcs.sql.
-- Run via ./run.sh. Every caller test runs in begin/rollback under SET LOCAL ROLE, and
-- assert_role() raises if the switch did not take, so a test cannot pass as the owner.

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

-- Runs `stmt` and passes only if it is refused with 42501 for lack of EXECUTE.
create or replace function public.assert_no_execute(label text, stmt text) returns void
language plpgsql as $$
begin
  execute stmt;
  raise exception 'FAIL %: the call was allowed', label;
exception when insufficient_privilege then
  if sqlerrm not like '%permission denied for function%' then
    raise exception 'HARNESS BROKEN %: refused, but not for EXECUTE: %', label, sqlerrm;
  end if;
  raise notice 'PASS %', label;
end $$;

-- The functions in public a role can execute, the test's own helpers left out.
create or replace function public.executable_by(role_name text) returns text
language sql as $$
  select string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text)
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and has_function_privilege(role_name, p.oid, 'execute')
    and p.proname not in ('assert_role', 'assert_eq', 'assert_no_execute', 'executable_by', 'holders')
$$;

-- Which of public (PUBLIC), anon, authenticated and service_role hold EXECUTE on every
-- function of that name, as one string; 'MISSING' when no such function exists.
create or replace function public.holders(fn_name text) returns text
language sql as $$
  select coalesce(string_agg(distinct concat_ws(',',
      case when has_function_privilege('public', p.oid, 'execute') then 'PUBLIC' end,
      case when has_function_privilege('anon', p.oid, 'execute') then 'anon' end,
      case when has_function_privilege('authenticated', p.oid, 'execute') then 'authenticated' end,
      case when has_function_privilege('service_role', p.oid, 'execute') then 'service_role' end), ' | '), 'MISSING')
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.proname = fn_name
$$;

grant execute on function public.assert_role(text), public.assert_eq(text, text, text),
  public.assert_no_execute(text, text)
  to key_auth_reader, judge_reader, anon, authenticated, service_role;

-- D1 both are gone, under any signature
select assert_eq('D1a update_org_billing is gone', holders('update_org_billing'), 'MISSING');
select assert_eq('D1b replace_entitlements is gone', holders('replace_entitlements'), 'MISSING');

-- D2 the four Vault functions are untouched: still there, still service_role only
select assert_eq('D2a vault_create_secret', holders('vault_create_secret'), 'service_role');
select assert_eq('D2b vault_get_secret', holders('vault_get_secret'), 'service_role');
select assert_eq('D2c vault_update_secret', holders('vault_update_secret'), 'service_role');
select assert_eq('D2d vault_delete_secret', holders('vault_delete_secret'), 'service_role');

-- D3 nobody's reach changed
select assert_eq('D3a readers', concat_ws(' ; ', executable_by('key_auth_reader'), executable_by('judge_reader')),
  'api_key_access(text) ; judge_org_plan(uuid)');
select assert_eq('D3b anon executes nothing', executable_by('anon'), null);
-- The three resolvers its RLS policies call; 20261007010000 revoked them from anon only.
select assert_eq('D3c authenticated', executable_by('authenticated'),
  'current_app_user_id(), current_user_org_ids(text[]), user_ancestor_org_ids()');

-- D4 the tables the two wrote are still there and still the service role's to write
begin;
set local role service_role;
select assert_role('service_role');
update public.organizations set billing_status = 'past_due', quota_version = quota_version + 1
  where id = '00000000-0000-0000-0000-00000000000b';
insert into public.entitlements (organization_id, feature_key, enabled)
  values ('00000000-0000-0000-0000-00000000000b', 'f', true);
select assert_eq('D4 service_role still writes organizations and entitlements directly',
  (select concat_ws('/', o.billing_status, o.quota_version::text, e.feature_key)
     from public.organizations o join public.entitlements e on e.organization_id = o.id
    where o.id = '00000000-0000-0000-0000-00000000000b'), 'past_due/2/f');
rollback;

-- D5 a replay ends in the same place: 20261209020000 creates the pair again, this drops it,
-- and a second run of this migration alone is a no-op
\ir ../../migrations/20261209020000_revoke_public_function_execute.sql
select assert_eq('D5a the earlier migration brings update_org_billing back', holders('update_org_billing'), 'service_role');
\ir ../../migrations/20261210010000_drop_unused_billing_rpcs.sql
\ir ../../migrations/20261210010000_drop_unused_billing_rpcs.sql
select assert_eq('D5b update_org_billing gone after replay', holders('update_org_billing'), 'MISSING');
select assert_eq('D5c replace_entitlements gone after replay', holders('replace_entitlements'), 'MISSING');
select assert_eq('D5d the Vault four remain after replay',
  (select count(*)::text from pg_proc where pronamespace = 'public'::regnamespace and proname like 'vault\_%\_secret'), '4');

\echo ALL ASSERTIONS PASSED
