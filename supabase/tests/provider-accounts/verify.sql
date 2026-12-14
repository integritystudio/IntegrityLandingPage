\set ON_ERROR_STOP on

-- Assertions for 20261213000000_provider_accounts.sql. Run via ./run.sh. Each block runs
-- in begin/rollback; caller tests switch role with SET LOCAL and assert_role() raises if
-- the switch did not take.

\set u1 '''00000000-0000-0000-0000-000000000001'''
\set u3 '''00000000-0000-0000-0000-000000000003'''
\set u4 '''00000000-0000-0000-0000-000000000004'''
\set growth '''00000000-0000-0000-0000-00000000000a'''
\set free '''00000000-0000-0000-0000-00000000000b'''
\set k1 '''10000000-0000-0000-0000-000000000001'''
\set k2 '''10000000-0000-0000-0000-000000000002'''
\set k3 '''10000000-0000-0000-0000-000000000003'''
\set k4 '''10000000-0000-0000-0000-000000000004'''
\set k5 '''10000000-0000-0000-0000-000000000005'''
\set k6 '''10000000-0000-0000-0000-000000000006'''
\set k7 '''10000000-0000-0000-0000-000000000007'''
\set k8 '''10000000-0000-0000-0000-000000000008'''
\set da '''aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'''
\set db '''bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'''
\set dc '''cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'''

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

-- Runs `stmt` and passes only if it raises with `expected` in the message.
create or replace function public.assert_raises(label text, stmt text, expected text) returns void
language plpgsql as $$
begin
  execute stmt;
  raise exception 'FAIL %: the statement was allowed', label;
exception when others then
  if sqlerrm like 'FAIL %' or position(expected in sqlerrm) = 0 then
    raise exception 'FAIL %: raised "%" expected "%"', label, sqlerrm, expected;
  end if;
  raise notice 'PASS %', label;
end $$;

create or replace function public.active_digests(key_id uuid) returns text
language sql as $$
  select coalesce(string_agg(left(account_ref_digest, 1), ',' order by account_ref_digest), '-')
  from public.provider_accounts where api_key_id = key_id and revoked_at is null
$$;

grant execute on function public.assert_role(text), public.assert_eq(text, text, text),
  public.assert_raises(text, text, text), public.active_digests(uuid)
  to anon, authenticated, service_role;

-- free-org shares keys; growth-org keeps the default.
update public.organizations set key_binding_policy = 'many-to-one' where id = :free;

-- P1 the policy column: default one-to-one, only the two values
select assert_eq('P1a existing orgs read one-to-one',
  (select key_binding_policy from public.organizations where id = :growth), 'one-to-one');
begin;
select assert_raises('P1b any other policy is refused',
  'update public.organizations set key_binding_policy = ''one-to-many''', 'organizations_key_binding_policy_check');
rollback;

-- P2 the service role binds through the RPC; the row takes the key's org
begin;
set local role service_role;
select assert_role('service_role');
select bind_provider_account(:u1, :k1, :da, 'personal') is not null as bound \gset
select assert_eq('P2a bound', :'bound', 't');
select assert_eq('P2b row carries the key, user, org and label',
  (select concat_ws('/', api_key_id, user_id, organization_id, label) from public.provider_accounts where account_ref_digest = :da),
  concat_ws('/', :k1, :u1, :growth, 'personal'));
rollback;

-- P3 digest and label shape
begin;
set local role service_role;
select assert_raises('P3a an uppercase digest is refused',
  format('select bind_provider_account(%L, %L, %L)', :u1, :k1, upper(:da)), 'provider_accounts_account_ref_digest_check');
select assert_raises('P3b a short digest is refused',
  format('select bind_provider_account(%L, %L, %L)', :u1, :k1, 'abc'), 'provider_accounts_account_ref_digest_check');
select assert_raises('P3c a label over 100 characters is refused',
  format('select bind_provider_account(%L, %L, %L, %L)', :u1, :k1, :da, repeat('x', 101)), 'provider_accounts_label_length_check');
rollback;

-- P4 one active row per digest, whichever key and whatever the policy
begin;
set local role service_role;
select bind_provider_account(:u1, :k1, :da);
select assert_raises('P4a the same digest on another key of the same user',
  format('select bind_provider_account(%L, %L, %L)', :u1, :k2, :da), 'provider_account_already_bound');
select assert_raises('P4b the same digest on a many-to-one org''s key',
  format('select bind_provider_account(%L, %L, %L)', :u3, :k6, :da), 'provider_account_already_bound');
select assert_raises('P4c a direct insert of the same digest',
  format('insert into public.provider_accounts (account_ref_digest, api_key_id, user_id, organization_id) values (%L, %L, %L, %L)',
         :da, :k2, :u1, :growth), 'provider_account_already_bound');
select assert_eq('P4d still one active row for the digest',
  (select count(*)::text from public.provider_accounts where account_ref_digest = :da and revoked_at is null), '1');
rollback;

-- P5 one-to-one: a second digest on one key is refused, by the RPC and by a direct insert
begin;
set local role service_role;
select bind_provider_account(:u1, :k1, :da);
select assert_raises('P5a second digest through the RPC',
  format('select bind_provider_account(%L, %L, %L)', :u1, :k1, :db), 'provider_account_key_already_bound');
select assert_raises('P5b second digest by direct insert',
  format('insert into public.provider_accounts (account_ref_digest, api_key_id, user_id, organization_id) values (%L, %L, %L, %L)',
         :db, :k1, :u1, :growth), 'provider_account_key_already_bound');
select assert_eq('P5c a second digest on another key of the same user binds',
  (select bind_provider_account(:u1, :k2, :db) is not null)::text, 'true');
select assert_eq('P5d each key holds one', active_digests(:k1) || '|' || active_digests(:k2), 'a|b');
rollback;

-- P6 many-to-one: one user's key carries several digests
begin;
set local role service_role;
select bind_provider_account(:u3, :k6, :da);
select bind_provider_account(:u3, :k6, :db);
select bind_provider_account(:u3, :k6, :dc);
select assert_eq('P6 three digests on one key', active_digests(:k6), 'a,b,c');
rollback;

-- P7 the key must be the row's user's, in the row's org
begin;
set local role service_role;
select assert_raises('P7a another user''s key through the RPC',
  format('select bind_provider_account(%L, %L, %L)', :u1, :k3, :da), 'provider_account_key_mismatch');
select assert_raises('P7b another user''s key on a many-to-one org',
  format('select bind_provider_account(%L, %L, %L)', :u1, :k6, :da), 'provider_account_key_mismatch');
select assert_raises('P7c a direct insert naming another org than the key''s',
  format('insert into public.provider_accounts (account_ref_digest, api_key_id, user_id, organization_id) values (%L, %L, %L, %L)',
         :da, :k8, :u1, :growth), 'provider_account_key_mismatch');
rollback;

-- P8 the key must be active
begin;
set local role service_role;
select assert_raises('P8a a revoked key',
  format('select bind_provider_account(%L, %L, %L)', :u1, :k4, :da), 'provider_account_key_not_active');
select assert_raises('P8b an inactive key',
  format('select bind_provider_account(%L, %L, %L)', :u1, :k5, :da), 'provider_account_key_not_active');
select assert_raises('P8c no such key',
  format('select bind_provider_account(%L, %L, %L)', :u1, gen_random_uuid(), :da), 'provider_account_key_not_active');
rollback;

-- P9 an unbound row counts for nothing: the digest rebinds, and the key takes another
begin;
set local role service_role;
select bind_provider_account(:u1, :k1, :da);
update public.provider_accounts set revoked_at = now() where account_ref_digest = :da;
select assert_eq('P9a the digest binds to another key',
  (select bind_provider_account(:u1, :k2, :da) is not null)::text, 'true');
select assert_eq('P9b the freed one-to-one key takes a new digest',
  (select bind_provider_account(:u1, :k1, :db) is not null)::text, 'true');
select assert_raises('P9c reactivating the old row is checked like an insert',
  format('update public.provider_accounts set revoked_at = null where account_ref_digest = %L and api_key_id = %L', :da, :k1),
  'provider_account_already_bound');
rollback;

-- P10 revoking a key revokes its rows, and the digest can be enrolled again
begin;
set local role service_role;
select bind_provider_account(:u3, :k6, :da);
select bind_provider_account(:u3, :k6, :db);
update public.api_keys set status = 'revoked', revoked_at = now() where id = :k6;
select assert_eq('P10a no active row left on the revoked key', active_digests(:k6), '-');
select assert_eq('P10b the rows carry the key''s revocation time',
  (select count(*)::text from public.provider_accounts p join public.api_keys k on k.id = p.api_key_id
    where p.api_key_id = :k6 and p.revoked_at = k.revoked_at), '2');
select assert_eq('P10c the digest enrols on another key',
  (select bind_provider_account(:u3, :k7, :da) is not null)::text, 'true');
update public.api_keys set status = 'inactive' where id = :k7;
select assert_eq('P10d an inactive key keeps its rows', active_digests(:k7), 'a');
rollback;

-- P11 rotation moves rows to the new key; the move is checked like an insert
begin;
set local role service_role;
select bind_provider_account(:u1, :k1, :da);
update public.provider_accounts set api_key_id = :k2 where api_key_id = :k1 and revoked_at is null;
select assert_eq('P11a moved to the same user''s other key', active_digests(:k1) || '|' || active_digests(:k2), '-|a');
select assert_raises('P11b moving to another user''s key is refused',
  format('update public.provider_accounts set api_key_id = %L where api_key_id = %L', :k3, :k2), 'provider_account_key_mismatch');
select assert_raises('P11c moving to a revoked key is refused',
  format('update public.provider_accounts set api_key_id = %L where api_key_id = %L', :k4, :k2), 'provider_account_key_not_active');
select bind_provider_account(:u1, :k1, :db);
select assert_raises('P11d moving onto a key that already holds one, under one-to-one, is refused',
  format('update public.provider_accounts set api_key_id = %L where api_key_id = %L', :k1, :k2), 'provider_account_key_already_bound');
rollback;

begin;
set local role service_role;
select bind_provider_account(:u3, :k6, :da);
select bind_provider_account(:u3, :k6, :db);
update public.provider_accounts set api_key_id = :k7 where api_key_id = :k6 and revoked_at is null;
select assert_eq('P11e a many-to-one key''s rows all move', active_digests(:k6) || '|' || active_digests(:k7), '-|a,b');
rollback;

-- P12 clients read their own rows and write nothing
insert into public.provider_accounts (account_ref_digest, api_key_id, user_id, organization_id)
  values (:da, :k1, :u1, :growth), (:db, :k3, :u4, :growth);

begin;
set local role authenticated;
select assert_role('authenticated');
select set_config('request.jwt.claims', '{"sub": "auth0|1", "role": "authenticated"}', true);
select assert_eq('P12a a signed-in user reads only their own row',
  (select string_agg(left(account_ref_digest, 1), ',') from public.provider_accounts), 'a');
select assert_raises('P12b nor inserts', format(
  'insert into public.provider_accounts (account_ref_digest, api_key_id, user_id, organization_id) values (%L, %L, %L, %L)',
  :dc, :k2, :u1, :growth), 'permission denied');
select assert_raises('P12c nor updates', 'update public.provider_accounts set label = ''x''', 'permission denied');
select assert_raises('P12d nor calls the RPC',
  format('select bind_provider_account(%L, %L, %L)', :u1, :k2, :dc), 'permission denied');
rollback;

begin;
set local role authenticated;
select assert_eq('P12e no subject reads nothing', (select count(*)::text from public.provider_accounts), '0');
rollback;

begin;
set local role anon;
select assert_role('anon');
select assert_raises('P12f anon has no table grant', 'select 1 from public.provider_accounts', 'permission denied');
select assert_raises('P12g anon cannot call the RPC',
  format('select bind_provider_account(%L, %L, %L)', :u1, :k2, :dc), 'permission denied');
rollback;

select assert_eq('P12h PUBLIC holds no EXECUTE on any of the three functions',
  (select string_agg(p, ',') from unnest(array[
     'public.bind_provider_account(uuid, uuid, text, text)',
     'public.enforce_provider_account_binding()',
     'public.revoke_provider_accounts_of_revoked_key()']) p
    where has_function_privilege('public', p, 'execute')
       or has_function_privilege('anon', p, 'execute')
       or has_function_privilege('authenticated', p, 'execute')), null);
select assert_eq('P12i RLS is on', (select relrowsecurity::text from pg_class where oid = 'public.provider_accounts'::regclass), 'true');

delete from public.provider_accounts;
