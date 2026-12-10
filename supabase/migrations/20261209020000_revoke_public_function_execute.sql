-- Close the functions in public that every role could execute.
--
-- Measured on production 2026-12-09 (read-only, has_function_privilege over pg_proc):
-- anon could execute 20 functions in public, and so could judge_reader and key_auth_reader,
-- whose migrations (20261209000000, 20261209010000) meant each to reach one. Two causes:
-- PostgreSQL grants EXECUTE on a new function to PUBLIC, of which every role is a member
-- whatever its noinherit, and hosted Supabase's default privileges add explicit grants to
-- anon, authenticated and service_role. No migration had revoked either from these.
--
-- 1. Six SECURITY DEFINER functions that exist only on production and in no migration:
--    update_org_billing, replace_entitlements and vault_{create,get,update,delete}_secret.
--    Any holder of the publishable key could set an org's plan and billing status, replace
--    its entitlements, and read or write Vault. Nothing calls them (no code in this repo
--    or observability-toolkit; the stripe-webhook writes the tables with the service-role
--    key), no API request named them in the retained log (24 hours), Vault holds no
--    secret, and no org's billing differs from its subscription. Their definitions are
--    recorded below as production holds them (pg_get_functiondef), so the ledger knows
--    them and the dev project, which never had them, matches. Recording them is not an
--    endorsement: update_org_billing and replace_entitlements set no search_path.
--
-- 2. Thirteen functions the migrations did create and left on the default grants: seven
--    trigger functions (never callable through the API, and a trigger fires without the
--    writer holding EXECUTE), five that run with the caller's rights, and
--    plan_to_api_key_tier, whose four callers are SECURITY DEFINER functions owned by the
--    owner of this one. Nothing calls any of them over the API.
--
-- 3. user_ancestor_org_ids() loses anon only. The policy users_view_ancestor_orgs on
--    organizations is `to authenticated` and calls it as the reader, so authenticated
--    keeps EXECUTE. (Its PUBLIC grant was already gone.)
--
-- service_role and the owner keep EXECUTE on all of them. After this, judge_reader and
-- key_auth_reader each execute exactly one function in public.

-- ---------------------------------------------------------------------------------------
-- 1. The six, as production holds them.
-- ---------------------------------------------------------------------------------------

create or replace function public.replace_entitlements(p_org_id uuid, p_entitlements jsonb)
 returns void
 language plpgsql
 security definer
as $function$
  BEGIN
    DELETE FROM entitlements WHERE organization_id = p_org_id;
    INSERT INTO entitlements (organization_id, feature_key, enabled, hard_limit, soft_limit)
    SELECT
      p_org_id,
      (ent->>'feature_key')::TEXT,
      (ent->>'enabled')::BOOLEAN,
      (ent->>'hard_limit')::INTEGER,
      (ent->>'soft_limit')::INTEGER
    FROM jsonb_array_elements(p_entitlements) AS ent;
  END;
  $function$;

create or replace function public.update_org_billing(p_org_id uuid, p_billing_status text, p_plan_key text default null::text, p_bump_quota_version boolean default false)
 returns void
 language plpgsql
 security definer
as $function$
  BEGIN
    UPDATE organizations
    SET
      billing_status = p_billing_status,
      current_plan   = COALESCE(p_plan_key, current_plan),
      quota_version  = CASE
        WHEN p_bump_quota_version THEN quota_version + 1
        ELSE quota_version
      END
    WHERE id = p_org_id;
  END;
  $function$;

create or replace function public.vault_create_secret(new_secret text, new_name text, new_description text default null::text)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
  DECLARE
    secret_id UUID;
  BEGIN
    INSERT INTO vault.secrets (secret, name, description)
    VALUES (new_secret, new_name, new_description)
    RETURNING id INTO secret_id;
    RETURN secret_id;
  END;
  $function$;

create or replace function public.vault_delete_secret(secret_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
  BEGIN
    DELETE FROM vault.secrets WHERE id = secret_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Secret not found: %', secret_id;
    END IF;
  END;
  $function$;

create or replace function public.vault_get_secret(secret_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
  DECLARE
    secret_value TEXT;
  BEGIN
    SELECT decrypted_secret INTO secret_value
    FROM vault.decrypted_secrets
    WHERE id = secret_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Secret not found: %', secret_id;
    END IF;
    RETURN secret_value;
  END;
  $function$;

create or replace function public.vault_update_secret(secret_id uuid, new_secret text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
  BEGIN
    UPDATE vault.secrets
    SET secret = new_secret, updated_at = NOW()
    WHERE id = secret_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Secret not found: %', secret_id;
    END IF;
  END;
  $function$;

-- ---------------------------------------------------------------------------------------
-- 2 and 3. The revokes, by name, so every overload is covered and a function a project
-- does not hold is skipped rather than failing the push.
-- ---------------------------------------------------------------------------------------

do $$
declare
  fn regprocedure;
begin
  for fn in
    select p.oid::regprocedure
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in (
        -- the six
        'update_org_billing', 'replace_entitlements',
        'vault_create_secret', 'vault_get_secret', 'vault_update_secret', 'vault_delete_secret',
        -- trigger functions
        'assign_default_role', 'memberships_default_org', 'organizations_propagate_tier',
        'update_timestamp', 'upsert_daily_usage_bucket', 'users_derive_tier',
        'users_stamp_default_org',
        -- caller's rights, no API caller
        'check_org_quota', 'create_audit_log_entry', 'enqueue_provisioning_job',
        'get_org_daily_usage', 'get_org_month_usage',
        -- called only from SECURITY DEFINER functions of the same owner
        'plan_to_api_key_tier'
      )
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;

  for fn in
    select p.oid::regprocedure
    from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname = 'user_ancestor_org_ids'
  loop
    execute format('revoke all on function %s from public, anon', fn);
  end loop;
end
$$;
