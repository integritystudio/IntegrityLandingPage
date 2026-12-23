\set ON_ERROR_STOP on

-- Assertions for 20261210000000_api_key_click_attempts.sql. Run via ./run.sh, which then
-- runs the two-session checks (C9, C10) that a single psql script cannot. The function is
-- security invoker and only service_role may call it, so every call below runs under
-- `set role service_role`.

create or replace function public.assert_eq(label text, actual text, expected text) returns void
language plpgsql as $$
begin
  if actual is distinct from expected then
    raise exception 'FAIL %: got % expected %', label, coalesce(actual, 'NULL'), coalesce(expected, 'NULL');
  end if;
  raise notice 'PASS %', label;
end $$;
grant execute on function public.assert_eq(text, text, text) to service_role;

-- C1 shape and privileges
select assert_eq('C1a RLS enabled on api_key_click_attempts',
  (select relrowsecurity::text from pg_class where oid = 'public.api_key_click_attempts'::regclass), 'true');
select assert_eq('C1b no policies on api_key_click_attempts',
  (select count(*)::text from pg_policy where polrelid = 'public.api_key_click_attempts'::regclass), '0');
select assert_eq('C1c anon and authenticated cannot execute supersede_api_key_attempts',
  (has_function_privilege('anon', 'public.supersede_api_key_attempts(text,uuid,uuid)', 'execute')
   or has_function_privilege('authenticated', 'public.supersede_api_key_attempts(text,uuid,uuid)', 'execute'))::text, 'false');
select assert_eq('C1d service_role can execute it',
  has_function_privilege('service_role', 'public.supersede_api_key_attempts(text,uuid,uuid)', 'execute')::text, 'true');
select assert_eq('C1e anon and authenticated have no privilege on the table',
  (has_table_privilege('anon', 'public.api_key_click_attempts', 'select')
   or has_table_privilege('anon', 'public.api_key_click_attempts', 'insert')
   or has_table_privilege('authenticated', 'public.api_key_click_attempts', 'select')
   or has_table_privilege('authenticated', 'public.api_key_click_attempts', 'insert'))::text, 'false');

set role service_role;

-- C2 a click's first attempt abandons nothing and is recorded
select assert_eq('C2a first attempt returns no key',
  (select count(*)::text from supersede_api_key_attempts('auth0|a', '30000000-0000-0000-0000-000000000001', '31000000-0000-0000-0000-000000000001')), '0');
select assert_eq('C2b first attempt is recorded',
  (select count(*)::text from api_key_click_attempts where owner_sub = 'auth0|a' and client_request_id = '30000000-0000-0000-0000-000000000001'), '1');

-- C3 a retry returns the key the first attempt minted, and that attempt can mint no more
select create_api_key_for_request('31000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'cccc0001', 'hash-c3', 'c3', 'starter');
select assert_eq('C3a retry returns the first attempt''s key',
  (select string_agg(k::text, ',') from supersede_api_key_attempts('auth0|a', '30000000-0000-0000-0000-000000000001', '31000000-0000-0000-0000-000000000002') k),
  (select id::text from api_keys where hash = 'hash-c3'));
select assert_eq('C3b the first attempt is marked abandoned',
  (select (abandoned_at is not null)::text from api_key_requests where request_id = '31000000-0000-0000-0000-000000000001'), 'true');

-- C4 a retry of an attempt that never reached create blocks that create
select count(*) from supersede_api_key_attempts('auth0|a', '30000000-0000-0000-0000-000000000004', '31000000-0000-0000-0000-000000000041');
select assert_eq('C4a retry of a keyless attempt returns no key',
  (select count(*)::text from supersede_api_key_attempts('auth0|a', '30000000-0000-0000-0000-000000000004', '31000000-0000-0000-0000-000000000042')), '0');
do $$
begin
  begin
    perform create_api_key_for_request('31000000-0000-0000-0000-000000000041',
      '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'cccc0004', 'hash-c4', 'c4', 'starter');
  exception when raise_exception then
    if sqlerrm = 'api_key_request_abandoned' then
      raise notice 'PASS C4b the superseded attempt''s create raises api_key_request_abandoned';
      return;
    end if;
    raise;
  end;
  raise exception 'FAIL C4b the superseded attempt still minted a key';
end $$;

-- C5 the same keys come back on every later retry, until the caller has revoked them
select assert_eq('C5 a third attempt returns the first attempt''s key again',
  (select string_agg(k::text, ',') from supersede_api_key_attempts('auth0|a', '30000000-0000-0000-0000-000000000001', '31000000-0000-0000-0000-000000000003') k),
  (select id::text from api_keys where hash = 'hash-c3'));

-- C6 another user's identical request id reaches none of these attempts
select assert_eq('C6 another owner with the same request id gets no key',
  (select count(*)::text from supersede_api_key_attempts('auth0|b', '30000000-0000-0000-0000-000000000001', '31000000-0000-0000-0000-000000000061')), '0');

-- C7 another click of the same user is left alone
select create_api_key_for_request('31000000-0000-0000-0000-000000000071',
  '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000a', 'cccc0007', 'hash-c7', 'c7', 'starter');
select count(*) from supersede_api_key_attempts('auth0|a', '30000000-0000-0000-0000-000000000007', '31000000-0000-0000-0000-000000000071');
select count(*) from supersede_api_key_attempts('auth0|a', '30000000-0000-0000-0000-000000000008', '31000000-0000-0000-0000-000000000081');
select assert_eq('C7 a new click does not abandon an earlier click''s attempt',
  (select coalesce(abandoned_at::text, 'live') from api_key_requests where request_id = '31000000-0000-0000-0000-000000000071'), 'live');

-- C8 repeating an attempt id abandons nothing of its own and records it once
select assert_eq('C8a the same attempt id repeated returns no key',
  (select count(*)::text from supersede_api_key_attempts('auth0|a', '30000000-0000-0000-0000-000000000007', '31000000-0000-0000-0000-000000000071')), '0');
select assert_eq('C8b and its own request is still live',
  (select coalesce(abandoned_at::text, 'live') from api_key_requests where request_id = '31000000-0000-0000-0000-000000000071'), 'live');

reset role;

-- C11 rows older than a day are dropped by the next call
insert into api_key_click_attempts (attempt_id, owner_sub, client_request_id, created_at)
  values ('31000000-0000-0000-0000-0000000000b1', 'auth0|old', '30000000-0000-0000-0000-0000000000b1', now() - interval '2 days');
set role service_role;
select count(*) from supersede_api_key_attempts('auth0|a', '30000000-0000-0000-0000-0000000000b2', '31000000-0000-0000-0000-0000000000b2');
reset role;
select assert_eq('C11 a day-old attempt row is gone',
  (select count(*)::text from api_key_click_attempts where owner_sub = 'auth0|old'), '0');

-- C13 rows from the previous UTC hour do not count toward the cap (window = date_trunc('hour'))
-- Direct insert as pgtest (table owner) to seed rows timestamped 30 minutes before the current hour.
insert into api_key_click_attempts (attempt_id, owner_sub, client_request_id, created_at) values
  ('31000000-0000-0000-0002-000000000001', 'auth0|prev-hour', '30000000-0000-0000-0002-000000000001', date_trunc('hour', now()) - interval '30 minutes'),
  ('31000000-0000-0000-0002-000000000002', 'auth0|prev-hour', '30000000-0000-0000-0002-000000000002', date_trunc('hour', now()) - interval '30 minutes'),
  ('31000000-0000-0000-0002-000000000003', 'auth0|prev-hour', '30000000-0000-0000-0002-000000000003', date_trunc('hour', now()) - interval '30 minutes'),
  ('31000000-0000-0000-0002-000000000004', 'auth0|prev-hour', '30000000-0000-0000-0002-000000000004', date_trunc('hour', now()) - interval '30 minutes'),
  ('31000000-0000-0000-0002-000000000005', 'auth0|prev-hour', '30000000-0000-0000-0002-000000000005', date_trunc('hour', now()) - interval '30 minutes');
set role service_role;
-- a new click in the current hour is admitted even though 5 rows exist from the previous hour
select count(*) from supersede_api_key_attempts('auth0|prev-hour', '30000000-0000-0000-0002-000000000006', '31000000-0000-0000-0002-000000000006');
select assert_eq('C13 previous-hour rows do not trigger the cap; 6th click admitted',
  (select count(*)::text from api_key_click_attempts where owner_sub = 'auth0|prev-hour'), '6');
reset role;

-- C12 fresh clicks beyond the hourly cap are not recorded; retries of known clicks still proceed
set role service_role;
select count(*) from supersede_api_key_attempts('auth0|capped', '30000000-0000-0000-0001-000000000001', '31000000-0000-0000-0001-000000000001');
select count(*) from supersede_api_key_attempts('auth0|capped', '30000000-0000-0000-0001-000000000002', '31000000-0000-0000-0001-000000000002');
select count(*) from supersede_api_key_attempts('auth0|capped', '30000000-0000-0000-0001-000000000003', '31000000-0000-0000-0001-000000000003');
select count(*) from supersede_api_key_attempts('auth0|capped', '30000000-0000-0000-0001-000000000004', '31000000-0000-0000-0001-000000000004');
select count(*) from supersede_api_key_attempts('auth0|capped', '30000000-0000-0000-0001-000000000005', '31000000-0000-0000-0001-000000000005');
select assert_eq('C12a five clicks recorded',
  (select count(*)::text from api_key_click_attempts where owner_sub = 'auth0|capped'), '5');
-- a sixth new click (new client_request_id) is not inserted when the owner is at the cap
select count(*) from supersede_api_key_attempts('auth0|capped', '30000000-0000-0000-0001-000000000006', '31000000-0000-0000-0001-000000000006');
select assert_eq('C12b 6th new click not recorded',
  (select count(*)::text from api_key_click_attempts where owner_sub = 'auth0|capped'), '5');
-- a retry of one of the first five clicks still inserts (needed to revoke any orphaned key)
select count(*) from supersede_api_key_attempts('auth0|capped', '30000000-0000-0000-0001-000000000001', '31000000-0000-0000-0001-000000000012');
select assert_eq('C12c retry of a known click inserts its new attempt row',
  (select count(*)::text from api_key_click_attempts where owner_sub = 'auth0|capped'), '6');
reset role;
