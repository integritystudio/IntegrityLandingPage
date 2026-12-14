\set ON_ERROR_STOP on

-- Assertions for 20261209020000_revoke_public_function_execute.sql.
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

-- R1 the six: only service_role (and the owner) may execute, whether the function was
-- there before the migration (a, b, d) or the migration created it (c, e, f)
select assert_eq('R1a update_org_billing', holders('update_org_billing'), 'service_role');
select assert_eq('R1b replace_entitlements', holders('replace_entitlements'), 'service_role');
select assert_eq('R1c vault_create_secret', holders('vault_create_secret'), 'service_role');
select assert_eq('R1d vault_get_secret', holders('vault_get_secret'), 'service_role');
select assert_eq('R1e vault_update_secret', holders('vault_update_secret'), 'service_role');
select assert_eq('R1f vault_delete_secret', holders('vault_delete_secret'), 'service_role');
select assert_eq('R1g all six are still security definer',
  (select count(*)::text from pg_proc where pronamespace = 'public'::regnamespace and prosecdef
    and proname in ('update_org_billing', 'replace_entitlements', 'vault_create_secret',
                    'vault_get_secret', 'vault_update_secret', 'vault_delete_secret')), '6');

-- R2 the calls are refused for lack of EXECUTE, not by something inside the function
begin;
set local role anon;
select assert_role('anon');
select assert_no_execute('R2a anon cannot set billing',
  'select public.update_org_billing(''00000000-0000-0000-0000-00000000000b'', ''active'', ''enterprise'', true)');
select assert_no_execute('R2b anon cannot replace entitlements',
  'select public.replace_entitlements(''00000000-0000-0000-0000-00000000000b'', ''[]''::jsonb)');
select assert_no_execute('R2c anon cannot read a Vault secret',
  'select public.vault_get_secret(''00000000-0000-0000-0000-000000000001'')');
select assert_no_execute('R2d anon cannot create a Vault secret', 'select public.vault_create_secret(''s'', ''n'')');
select assert_no_execute('R2e anon cannot update a Vault secret',
  'select public.vault_update_secret(''00000000-0000-0000-0000-000000000001'', ''s'')');
select assert_no_execute('R2f anon cannot delete a Vault secret',
  'select public.vault_delete_secret(''00000000-0000-0000-0000-000000000001'')');
rollback;

begin;
set local role authenticated;
select assert_role('authenticated');
select assert_no_execute('R2g authenticated cannot set billing',
  'select public.update_org_billing(''00000000-0000-0000-0000-00000000000b'', ''active'', ''enterprise'', true)');
select assert_no_execute('R2h authenticated cannot replace entitlements',
  'select public.replace_entitlements(''00000000-0000-0000-0000-00000000000b'', ''[]''::jsonb)');
select assert_no_execute('R2i authenticated cannot read a Vault secret',
  'select public.vault_get_secret(''00000000-0000-0000-0000-000000000001'')');
rollback;

begin;
set local role key_auth_reader;
select assert_role('key_auth_reader');
select assert_no_execute('R2j key_auth_reader cannot set billing',
  'select public.update_org_billing(''00000000-0000-0000-0000-00000000000b'', ''active'', ''enterprise'', true)');
rollback;

begin;
set local role judge_reader;
select assert_role('judge_reader');
select assert_no_execute('R2k judge_reader cannot read a Vault secret',
  'select public.vault_get_secret(''00000000-0000-0000-0000-000000000001'')');
rollback;

-- R3 service_role keeps them, and the bodies are production's, not the fixture's
begin;
set local role service_role;
select assert_role('service_role');
select public.update_org_billing('00000000-0000-0000-0000-00000000000b', 'past_due', 'growth', true);
select public.replace_entitlements('00000000-0000-0000-0000-00000000000b',
  '[{"feature_key":"f","enabled":true,"hard_limit":5,"soft_limit":3}]'::jsonb);
rollback;

begin;
select public.update_org_billing('00000000-0000-0000-0000-00000000000b', 'past_due', 'growth', true);
-- quota_version starts at its column default, 1 (20260320000000).
select assert_eq('R3a update_org_billing writes status, plan and bumps quota_version',
  (select concat_ws('/', billing_status, current_plan, quota_version::text) from public.organizations
    where id = '00000000-0000-0000-0000-00000000000b'), 'past_due/growth/2');
select public.replace_entitlements('00000000-0000-0000-0000-00000000000b',
  '[{"feature_key":"f","enabled":true,"hard_limit":5,"soft_limit":3}]'::jsonb);
select assert_eq('R3b replace_entitlements writes the rows',
  (select concat_ws('/', feature_key, enabled::text, hard_limit::text, soft_limit::text) from public.entitlements
    where organization_id = '00000000-0000-0000-0000-00000000000b'), 'f/true/5/3');
rollback;

-- R4 the thirteen: only service_role (and the owner)
select assert_eq('R4a assign_default_role', holders('assign_default_role'), 'service_role');
select assert_eq('R4b memberships_default_org', holders('memberships_default_org'), 'service_role');
select assert_eq('R4c organizations_propagate_tier', holders('organizations_propagate_tier'), 'service_role');
select assert_eq('R4d update_timestamp', holders('update_timestamp'), 'service_role');
select assert_eq('R4e upsert_daily_usage_bucket', holders('upsert_daily_usage_bucket'), 'service_role');
select assert_eq('R4f users_derive_tier', holders('users_derive_tier'), 'service_role');
select assert_eq('R4g users_stamp_default_org', holders('users_stamp_default_org'), 'service_role');
select assert_eq('R4h check_org_quota', holders('check_org_quota'), 'service_role');
select assert_eq('R4i create_audit_log_entry', holders('create_audit_log_entry'), 'service_role');
select assert_eq('R4j enqueue_provisioning_job', holders('enqueue_provisioning_job'), 'service_role');
select assert_eq('R4k get_org_daily_usage', holders('get_org_daily_usage'), 'service_role');
select assert_eq('R4l get_org_month_usage', holders('get_org_month_usage'), 'service_role');
select assert_eq('R4m plan_to_api_key_tier', holders('plan_to_api_key_tier'), 'service_role');

-- R5 the resolver loses anon and keeps authenticated, whose policy calls it
select assert_eq('R5a user_ancestor_org_ids', holders('user_ancestor_org_ids'), 'authenticated,service_role');

begin;
set local role authenticated;
select assert_role('authenticated');
-- User 1, an active member of growth-org only.
select set_config('request.jwt.claims', '{"sub": "auth0|1", "role": "authenticated"}', true);
select assert_eq('R5b authenticated still reads organizations through the policy',
  (select count(*)::text from public.organizations), '1');
rollback;

begin;
set local role anon;
select assert_role('anon');
select assert_no_execute('R5c anon cannot call the resolver', 'select * from public.user_ancestor_org_ids()');
rollback;

-- R6 what each role can now execute in public, as an explicit list: one function per reader
select assert_eq('R6a key_auth_reader executes exactly its function',
  executable_by('key_auth_reader'), 'api_key_access(text)');
select assert_eq('R6b judge_reader executes exactly its function',
  executable_by('judge_reader'), 'judge_org_plan(uuid)');
select assert_eq('R6c anon executes nothing', executable_by('anon'), null);
select assert_eq('R6d authenticated executes the three resolvers its policies call',
  executable_by('authenticated'), 'current_app_user_id(), current_user_org_ids(text[]), user_ancestor_org_ids()');
select assert_eq('R6e PUBLIC executes nothing', executable_by('public'), null);

-- R7 nothing that worked stops working. The readers' functions call plan_to_api_key_tier
-- as their owner; a trigger fires without the writer holding EXECUTE on its function.
begin;
set local role key_auth_reader;
select assert_role('key_auth_reader');
select assert_eq('R7a api_key_access still maps the plan',
  (select concat_ws('/', allowed::text, current_plan) from public.api_key_access('h-ok')), 'true/growth');
rollback;

begin;
set local role judge_reader;
select assert_role('judge_reader');
select assert_eq('R7b judge_org_plan still answers',
  (select count(*)::text from public.judge_org_plan('00000000-0000-0000-0000-00000000000a')), '1');
rollback;

begin;
set local role authenticated;
select assert_role('authenticated');
update public.touched set id = 1 where id = 1;
select assert_eq('R7c update_timestamp fires for a role without EXECUTE on it',
  (select (updated_at is not null)::text from public.touched where id = 1), 'true');
rollback;

begin;
set local role service_role;
select assert_role('service_role');
update public.organizations set current_plan = 'enterprise' where id = '00000000-0000-0000-0000-00000000000a';
select assert_eq('R7d organizations_propagate_tier still carries a plan change to members',
  (select tier::text from public.users where id = '00000000-0000-0000-0000-000000000001'), 'enterprise');
rollback;

-- R8 re-applying the migration changes nothing (a second push, or a ledger repair re-run)
\ir ../../migrations/20261209020000_revoke_public_function_execute.sql
select assert_eq('R8a readers unchanged after re-apply',
  concat_ws(' ; ', executable_by('key_auth_reader'), executable_by('judge_reader')),
  'api_key_access(text) ; judge_org_plan(uuid)');
select assert_eq('R8b anon still executes nothing after re-apply', executable_by('anon'), null);
select assert_eq('R8c update_org_billing still service_role only after re-apply',
  holders('update_org_billing'), 'service_role');
