\set ON_ERROR_STOP on

-- Assertions for 20261209010000_api_key_access.sql.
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

-- One key's answer as a single string: found/allowed/reason/plan/billing/last org digit.
create or replace function public.access_row(hash text) returns text
language sql as $$
  select concat_ws('/', found::text, allowed::text, coalesce(reason, '-'), coalesce(current_plan, '-'),
                   coalesce(billing_status, '-'), coalesce(right(org_id::text, 1), '-'))
  from public.api_key_access(hash)
$$;

-- The functions in public a role can execute, the test's own helpers left out.
create or replace function public.executable_by(role_name text) returns text
language sql as $$
  select string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text)
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and has_function_privilege(role_name, p.oid, 'execute')
    and p.proname not in ('assert_role', 'assert_eq', 'assert_no_execute', 'assert_no_table',
                          'access_row', 'executable_by')
$$;

-- The helpers are called inside SET LOCAL ROLE blocks.
grant execute on function public.assert_role(text), public.assert_eq(text, text, text),
  public.assert_no_execute(text, text), public.assert_no_table(text, text)
  to key_auth_reader, judge_reader, anon, authenticated, service_role;
grant execute on function public.access_row(text) to key_auth_reader, service_role;

-- K1 an allowed key returns its org, the plan as the key quota maps it, and the raw billing status
begin;
set local role key_auth_reader;
select assert_role('key_auth_reader');
select assert_eq('K1a active key, active member, growth org', access_row('h-ok'), 'true/true/-/growth/active/a');
select assert_eq('K1b a future expiry does not refuse', access_row('h-future'), 'true/true/-/growth/active/a');
select assert_eq('K1c plan ''free'' reads starter', access_row('h-free'), 'true/true/-/starter/active/b');
select assert_eq('K1d billing never refuses: past_due is allowed and reported', access_row('h-pastdue'), 'true/true/-/enterprise/past_due/c');
select assert_eq('K1e blocked = null is not blocked', access_row('h-nullblocked'), 'true/true/-/growth/active/a');
rollback;

-- K2 each refusal reason
begin;
set local role key_auth_reader;
select assert_role('key_auth_reader');
select assert_eq('K2a status inactive', access_row('h-inactive'), 'true/false/key_not_active/growth/active/a');
select assert_eq('K2b status revoked', access_row('h-revoked'), 'true/false/key_not_active/growth/active/a');
select assert_eq('K2c status expired', access_row('h-status-expired'), 'true/false/key_not_active/growth/active/a');
select assert_eq('K2d status active but revoked_at set', access_row('h-revoked-at'), 'true/false/key_not_active/growth/active/a');
select assert_eq('K2e expires_at in the past', access_row('h-expired'), 'true/false/key_expired/growth/active/a');
select assert_eq('K2f owner blocked', access_row('h-blocked'), 'true/false/user_blocked/growth/active/a');
select assert_eq('K2g membership suspended', access_row('h-suspended'), 'true/false/membership_not_active/growth/active/a');
select assert_eq('K2h membership invited', access_row('h-invited'), 'true/false/membership_not_active/growth/active/a');
select assert_eq('K2i no membership row', access_row('h-nomember'), 'true/false/membership_not_active/growth/active/a');
select assert_eq('K2j active member of another org only', access_row('h-otherorg'), 'true/false/membership_not_active/starter/active/b');
rollback;

-- K3 an unknown hash returns one row saying so, and nothing about any org
begin;
set local role key_auth_reader;
select assert_role('key_auth_reader');
select assert_eq('K3a unknown hash', access_row('h-none'), 'false/false/key_unknown/-/-/-');
select assert_eq('K3b null hash', access_row(null), 'false/false/key_unknown/-/-/-');
select assert_eq('K3c exactly one row for an unknown hash',
  (select count(*)::text from public.api_key_access('h-none')), '1');
select assert_eq('K3d exactly one row for a known hash',
  (select count(*)::text from public.api_key_access('h-ok')), '1');
rollback;

-- K4 when several reasons apply, the first in the documented order is returned
begin;
set local role key_auth_reader;
select assert_role('key_auth_reader');
select assert_eq('K4a not-active before expired and blocked', access_row('h-inactive-blocked'), 'true/false/key_not_active/growth/active/a');
select assert_eq('K4b expired before blocked', access_row('h-expired-blocked'), 'true/false/key_expired/growth/active/a');
select assert_eq('K4c blocked before membership', access_row('h-blocked-nomember'), 'true/false/user_blocked/starter/active/b');
rollback;

-- K5 key_auth_reader can read and write no table, the function's own included
begin;
set local role key_auth_reader;
select assert_role('key_auth_reader');
select assert_no_table('K5a no select on api_keys', 'select count(*) from public.api_keys');
select assert_no_table('K5b no update on api_keys', 'update public.api_keys set status = ''active''');
select assert_no_table('K5c no select on users', 'select count(*) from public.users');
select assert_no_table('K5d no select on organization_memberships', 'select count(*) from public.organization_memberships');
select assert_no_table('K5e no select on organizations', 'select count(*) from public.organizations');
rollback;

select assert_eq('K5f no table privilege of any kind in public',
  (select string_agg(privilege_type, ',') from information_schema.role_table_grants
    where grantee = 'key_auth_reader' and table_schema = 'public'), null);

-- K6 anon and authenticated cannot call it, despite the hosted default privileges
begin;
set local role anon;
select assert_role('anon');
select assert_no_execute('K6a anon refused', 'select * from public.api_key_access(''h-ok'')');
rollback;

begin;
set local role authenticated;
select assert_role('authenticated');
select assert_no_execute('K6b authenticated refused', 'select * from public.api_key_access(''h-ok'')');
rollback;

select assert_eq('K6c PUBLIC holds no EXECUTE',
  has_function_privilege('public', 'public.api_key_access(text)', 'execute')::text, 'false');

-- K7 service_role keeps EXECUTE, so operators can call it
begin;
set local role service_role;
select assert_role('service_role');
select assert_eq('K7 service_role reads a key', access_row('h-ok'), 'true/true/-/growth/active/a');
rollback;

-- K8 what each reader role can execute in public, as an explicit list. A role with no
-- grant of its own still executes whatever PUBLIC may (every role is a member of PUBLIC;
-- noinherit does not change that), so a reader reaches more than its one function wherever
-- a function's PUBLIC grant was never revoked. Here that is the tier mapping and the two
-- trigger functions of 20260927000000. On a hosted project, list the same set with
-- executable_by's query: anything on it beyond the reader's own function is reachable
-- with a leaked reader credential.
select assert_eq('K8a key_auth_reader executes its function and what PUBLIC may',
  executable_by('key_auth_reader'),
  'api_key_access(text), organizations_propagate_tier(), plan_to_api_key_tier(text), users_derive_tier()');
select assert_eq('K8b judge_reader executes its function and what PUBLIC may',
  executable_by('judge_reader'),
  'judge_org_plan(uuid), organizations_propagate_tier(), plan_to_api_key_tier(text), users_derive_tier()');

begin;
set local role judge_reader;
select assert_role('judge_reader');
select assert_no_execute('K8c judge_reader cannot call api_key_access', 'select * from public.api_key_access(''h-ok'')');
rollback;

begin;
set local role key_auth_reader;
select assert_role('key_auth_reader');
select assert_no_execute('K8d key_auth_reader cannot call judge_org_plan',
  'select * from public.judge_org_plan(''00000000-0000-0000-0000-00000000000a'')');
rollback;

-- K9 PostgREST can switch to the role, and the function is hardened
select assert_eq('K9a authenticator is a member of key_auth_reader',
  pg_has_role('authenticator', 'key_auth_reader', 'member')::text, 'true');
select assert_eq('K9b key_auth_reader cannot log in',
  (select rolcanlogin::text from pg_roles where rolname = 'key_auth_reader'), 'false');
select assert_eq('K9c security definer',
  (select prosecdef::text from pg_proc where oid = 'public.api_key_access(text)'::regprocedure), 'true');
select assert_eq('K9d empty search_path',
  (select array_to_string(proconfig, ',') from pg_proc where oid = 'public.api_key_access(text)'::regprocedure), 'search_path=""');
select assert_eq('K9e stable, so PostgREST runs it in a read-only transaction',
  (select provolatile::text from pg_proc where oid = 'public.api_key_access(text)'::regprocedure), 's');

-- K10 re-applying the migration changes nothing (a second push, or a ledger repair re-run)
\ir ../../migrations/20261209010000_api_key_access.sql
select assert_eq('K10a anon still refused after re-apply',
  has_function_privilege('anon', 'public.api_key_access(text)', 'execute')::text, 'false');
select assert_eq('K10b key_auth_reader still allowed after re-apply',
  has_function_privilege('key_auth_reader', 'public.api_key_access(text)', 'execute')::text, 'true');
