\set ON_ERROR_STOP on

-- Assertions for 20261214000000_key_binding_policy_change.sql. Run via ./run.sh. Each
-- block runs in begin/rollback as service_role, the only role the functions are granted to.

\set u1 '''00000000-0000-0000-0000-000000000001'''
\set u3 '''00000000-0000-0000-0000-000000000003'''
\set growth '''00000000-0000-0000-0000-00000000000a'''
\set free '''00000000-0000-0000-0000-00000000000b'''
\set k6 '''10000000-0000-0000-0000-000000000006'''
\set k7 '''10000000-0000-0000-0000-000000000007'''
\set k8 '''10000000-0000-0000-0000-000000000008'''
\set da '''aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'''
\set db '''bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'''
\set dc '''cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'''

create or replace function public.assert_eq(label text, actual text, expected text) returns void
language plpgsql as $$
begin
  if actual is distinct from expected then
    raise exception 'FAIL %: got % expected %', label, coalesce(actual, 'NULL'), coalesce(expected, 'NULL');
  end if;
  raise notice 'PASS %', label;
end $$;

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

create or replace function public.policy_of(org uuid) returns text
language sql as $$ select key_binding_policy from public.organizations where id = org $$;

create or replace function public.key_of(digest text) returns text
language sql as $$
  select api_key_id::text from public.provider_accounts where account_ref_digest = digest and revoked_at is null
$$;

grant execute on function public.assert_eq(text, text, text), public.assert_raises(text, text, text),
  public.policy_of(uuid), public.key_of(text) to service_role;

-- K1 who may set the policy
begin;
set local role service_role;
select set_key_binding_policy(:u3, :free, 'one-to-one');
select assert_eq('K1a an active owner sets it', policy_of(:free), 'one-to-one');
select set_key_binding_policy(:u1, :free, 'many-to-one');
select assert_eq('K1b an active admin sets it', policy_of(:free), 'many-to-one');
select assert_raises('K1c a member is refused',
  format('select set_key_binding_policy(%L, %L, %L)', :u1, :growth, 'many-to-one'), 'key_binding_policy_forbidden');
select assert_raises('K1d a non-member is refused',
  format('select set_key_binding_policy(%L, %L, %L)', :u3, :growth, 'many-to-one'), 'key_binding_policy_forbidden');
select assert_raises('K1e any other policy is refused',
  format('select set_key_binding_policy(%L, %L, %L)', :u3, :free, 'one-to-many'), 'key_binding_policy_invalid');
select assert_eq('K1f growth-org is unchanged', policy_of(:growth), 'one-to-one');
rollback;

begin;
update public.organization_memberships set status = 'suspended' where organization_id = :free and user_id = :u3;
set local role service_role;
select assert_raises('K1g a suspended owner is refused',
  format('select set_key_binding_policy(%L, %L, %L)', :u3, :free, 'one-to-one'), 'key_binding_policy_forbidden');
rollback;

-- K2 one-to-one is refused while a key is shared, and allowed once it is split
begin;
set local role service_role;
select bind_provider_account(:u3, :k6, :da);
select bind_provider_account(:u3, :k6, :db);
select assert_raises('K2a refused while k6 carries two digests',
  format('select set_key_binding_policy(%L, %L, %L)', :u3, :free, 'one-to-one'), 'key_binding_policy_key_shared');
select assert_eq('K2b the policy is unchanged', policy_of(:free), 'many-to-one');
select move_provider_accounts(:u3, jsonb_build_array(jsonb_build_object('accountRefDigest', :db, 'apiKeyId', :k7)));
select assert_eq('K2c db moved to k7', key_of(:db), :k7);
select set_key_binding_policy(:u3, :free, 'one-to-one');
select assert_eq('K2d allowed once no key is shared', policy_of(:free), 'one-to-one');
select assert_raises('K2e and a share is then refused',
  format('select bind_provider_account(%L, %L, %L)', :u3, :k6, :dc), 'provider_account_key_already_bound');
rollback;

-- K3 a move is all or none
begin;
set local role service_role;
select bind_provider_account(:u3, :k6, :da);
select bind_provider_account(:u3, :k6, :db);
select assert_raises('K3a an unbound digest among the moves',
  format('select move_provider_accounts(%L, %L)', :u3,
    jsonb_build_array(jsonb_build_object('accountRefDigest', :db, 'apiKeyId', :k7), jsonb_build_object('accountRefDigest', :dc, 'apiKeyId', :k7))),
  'provider_account_not_found');
select assert_eq('K3b the earlier move in the call was undone', key_of(:db), :k6);
select assert_raises('K3c another user''s digest',
  format('select move_provider_accounts(%L, %L)', :u1, jsonb_build_array(jsonb_build_object('accountRefDigest', :da, 'apiKeyId', :k8))),
  'provider_account_not_found');
select assert_raises('K3d onto another user''s key',
  format('select move_provider_accounts(%L, %L)', :u3, jsonb_build_array(jsonb_build_object('accountRefDigest', :da, 'apiKeyId', :k8))),
  'provider_account_key_mismatch');
select assert_eq('K3e da stayed on k6', key_of(:da), :k6);
rollback;

-- K4 only the service role may call either function
select assert_eq('K4a PUBLIC, anon and authenticated hold no EXECUTE',
  (select string_agg(p, ',') from unnest(array[
     'public.set_key_binding_policy(uuid, uuid, text)',
     'public.move_provider_accounts(uuid, jsonb)']) p
    where has_function_privilege('public', p, 'execute')
       or has_function_privilege('anon', p, 'execute')
       or has_function_privilege('authenticated', p, 'execute')), null);
select assert_eq('K4b the service role holds both',
  (select count(*)::text from unnest(array[
     'public.set_key_binding_policy(uuid, uuid, text)',
     'public.move_provider_accounts(uuid, jsonb)']) p
    where has_function_privilege('service_role', p, 'execute')), '2');
