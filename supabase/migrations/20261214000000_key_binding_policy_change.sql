-- Changing an organization's key_binding_policy without SQL by hand (env-settings
-- docs/BACKLOG.md IKR2), and moving several provider-account bindings in one transaction,
-- which `obtool rebind --split` needs to take a shared key apart before an org returns
-- to one-to-one.
--
--   set_key_binding_policy  an active owner or admin of the org sets its policy. Refused
--                           with key_binding_policy_key_shared while any key in the org
--                           carries more than one active binding: split those first.
--   move_provider_accounts  moves each named digest of one user to the key given for it,
--                           all or none; the binding trigger checks every move.
--
-- set_key_binding_policy locks the org row FOR UPDATE. A new binding already holds FOR KEY
-- SHARE on that row through the organization_id foreign key, and the two conflict, so a
-- share racing a switch to one-to-one either commits first (and the switch sees the shared
-- key and refuses) or waits and then reads the new policy in the binding trigger (and is
-- refused itself). The column update alone would not do: it takes FOR NO KEY UPDATE, which
-- does not conflict with FOR KEY SHARE. A move changes no foreign key into organizations,
-- so move_provider_accounts takes FOR SHARE on each org it touches itself.
--
-- Refusal codes, matched on by the provider-accounts Edge Function:
--   key_binding_policy_invalid     the policy is not one-to-one or many-to-one
--   key_binding_policy_forbidden   the user is not an active owner or admin of the org
--   key_binding_policy_key_shared  one-to-one asked while a key carries several bindings
--   provider_account_not_found     a digest to move is not an active binding of the user

create function public.set_key_binding_policy(
  p_user_id uuid,
  p_organization_id uuid,
  p_policy text
) returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_policy is null or p_policy not in ('one-to-one', 'many-to-one') then
    raise exception 'key_binding_policy_invalid';
  end if;
  if not exists (select 1 from public.organization_memberships m
                  where m.organization_id = p_organization_id
                    and m.user_id = p_user_id
                    and m.status = 'active'
                    and m.role in ('owner', 'admin')) then
    raise exception 'key_binding_policy_forbidden';
  end if;

  perform 1 from public.organizations o where o.id = p_organization_id for update;

  if p_policy = 'one-to-one'
     and exists (select 1 from public.provider_accounts p
                  where p.organization_id = p_organization_id
                    and p.revoked_at is null
                  group by p.api_key_id
                 having count(*) > 1) then
    raise exception 'key_binding_policy_key_shared';
  end if;

  update public.organizations set key_binding_policy = p_policy where id = p_organization_id;
end $$;

-- p_moves: [{ "accountRefDigest": "<64 hex>", "apiKeyId": "<uuid>" }, ...]
create function public.move_provider_accounts(p_user_id uuid, p_moves jsonb) returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_move jsonb;
begin
  for v_move in select value from jsonb_array_elements(p_moves) loop
    perform 1 from public.organizations o
      join public.provider_accounts p on p.organization_id = o.id
     where p.account_ref_digest = v_move ->> 'accountRefDigest'
       and p.user_id = p_user_id
       and p.revoked_at is null
       for share of o;
    update public.provider_accounts
       set api_key_id = (v_move ->> 'apiKeyId')::uuid
     where account_ref_digest = v_move ->> 'accountRefDigest'
       and user_id = p_user_id
       and revoked_at is null;
    if not found then
      raise exception 'provider_account_not_found';
    end if;
  end loop;
end $$;

revoke execute on function public.set_key_binding_policy(uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.move_provider_accounts(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.set_key_binding_policy(uuid, uuid, text) to service_role;
grant execute on function public.move_provider_accounts(uuid, jsonb) to service_role;
