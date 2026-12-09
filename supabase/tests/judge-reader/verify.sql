\set ON_ERROR_STOP on

-- Assertions for 20261209000000_judge_reader_role.sql.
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

-- Runs `stmt` and passes only if it is refused with 42501 for lack of a table grant.
create or replace function public.assert_no_table(label text, stmt text) returns void
language plpgsql as $$
begin
  execute stmt;
  raise exception 'FAIL %: the statement was allowed', label;
exception when insufficient_privilege then
  if sqlerrm not like '%permission denied for table%' then
    raise exception 'HARNESS BROKEN %: refused, but not for a table grant: %', label, sqlerrm;
  end if;
  raise notice 'PASS %', label;
end $$;

-- The helpers are called inside SET LOCAL ROLE blocks.
grant execute on function public.assert_role(text), public.assert_eq(text, text, text),
  public.assert_no_execute(text, text), public.assert_no_table(text, text)
  to judge_reader, anon, authenticated, service_role;

create or replace function public.plan_row(org uuid) returns text
language sql as $$
  select coalesce((select current_plan || '/' || billing_status from public.judge_org_plan(org)), 'no row')
$$;
grant execute on function public.plan_row(uuid) to judge_reader, service_role;

-- J1 judge_reader reads each org's plan as the key quota maps it, with its billing status
begin;
set local role judge_reader;
select assert_role('judge_reader');
select assert_eq('J1a growth plan, active', plan_row('00000000-0000-0000-0000-00000000000a'), 'growth/active');
select assert_eq('J1b plan ''free'' reads starter', plan_row('00000000-0000-0000-0000-00000000000b'), 'starter/active');
select assert_eq('J1c enterprise plan keeps its billing status', plan_row('00000000-0000-0000-0000-00000000000c'), 'enterprise/past_due');
select assert_eq('J1d mapping is case-insensitive', plan_row('00000000-0000-0000-0000-00000000000d'), 'growth/active');
select assert_eq('J1e unknown plan reads starter', plan_row('00000000-0000-0000-0000-00000000000e'), 'starter/active');
select assert_eq('J1f unknown org returns no row', plan_row('00000000-0000-0000-0000-0000000000ff'), 'no row');
rollback;

-- J2 judge_reader can read and write no table, the function's own included
begin;
set local role judge_reader;
select assert_role('judge_reader');
select assert_no_table('J2a no select on organizations', 'select count(*) from public.organizations');
select assert_no_table('J2b no update on organizations', 'update public.organizations set current_plan = ''enterprise''');
select assert_no_table('J2c no select on users', 'select count(*) from public.users');
rollback;

select assert_eq('J2d no table privilege of any kind in public',
  (select string_agg(privilege_type, ',') from information_schema.role_table_grants
    where grantee = 'judge_reader' and table_schema = 'public'), null);

-- J2e what judge_reader can execute in public, as an explicit list. No table grant says
-- nothing about functions: every role is a member of PUBLIC (noinherit does not change
-- that), so judge_reader also executes any function whose PUBLIC grant was never revoked.
-- Here that is the tier mapping and the two trigger functions of 20260927000000. On a
-- hosted project, run the same query: anything on the list beyond judge_org_plan is
-- reachable with a leaked judge_reader credential.
select assert_eq('J2e judge_reader executes its function and what PUBLIC may',
  (select string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text)
     from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and has_function_privilege('judge_reader', p.oid, 'execute')
      and p.proname not in ('assert_role', 'assert_eq', 'assert_no_execute', 'assert_no_table', 'plan_row')),
  'judge_org_plan(uuid), organizations_propagate_tier(), plan_to_api_key_tier(text), users_derive_tier()');

-- J3 anon and authenticated cannot call it, despite the hosted default privileges
begin;
set local role anon;
select assert_role('anon');
select assert_no_execute('J3a anon refused', 'select * from public.judge_org_plan(''00000000-0000-0000-0000-00000000000a'')');
rollback;

begin;
set local role authenticated;
select assert_role('authenticated');
select assert_no_execute('J3b authenticated refused', 'select * from public.judge_org_plan(''00000000-0000-0000-0000-00000000000a'')');
rollback;

select assert_eq('J3c PUBLIC holds no EXECUTE',
  has_function_privilege('public', 'public.judge_org_plan(uuid)', 'execute')::text, 'false');

-- J4 service_role keeps EXECUTE, so operators can call it as the receiver would
begin;
set local role service_role;
select assert_role('service_role');
select assert_eq('J4 service_role reads a plan', plan_row('00000000-0000-0000-0000-00000000000a'), 'growth/active');
rollback;

-- J5 PostgREST can switch to the role, and the function is hardened
select assert_eq('J5a authenticator is a member of judge_reader',
  pg_has_role('authenticator', 'judge_reader', 'member')::text, 'true');
select assert_eq('J5b judge_reader cannot log in',
  (select rolcanlogin::text from pg_roles where rolname = 'judge_reader'), 'false');
select assert_eq('J5c security definer',
  (select prosecdef::text from pg_proc where oid = 'public.judge_org_plan(uuid)'::regprocedure), 'true');
select assert_eq('J5d empty search_path',
  (select array_to_string(proconfig, ',') from pg_proc where oid = 'public.judge_org_plan(uuid)'::regprocedure), 'search_path=""');

-- J6 re-applying the migration changes nothing (a second push, or a ledger repair re-run)
\ir ../../migrations/20261209000000_judge_reader_role.sql
select assert_eq('J6a anon still refused after re-apply',
  has_function_privilege('anon', 'public.judge_org_plan(uuid)', 'execute')::text, 'false');
select assert_eq('J6b judge_reader still allowed after re-apply',
  has_function_privilege('judge_reader', 'public.judge_org_plan(uuid)', 'execute')::text, 'true');
