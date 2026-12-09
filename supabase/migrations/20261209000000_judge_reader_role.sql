-- A Postgres role for observability-toolkit's hosted judge (services/obtool-judge), so the
-- Worker that spends money never holds the service-role key.
--
-- The judge needs one fact per org: its plan and billing status, for the daily call cap
-- (src/quota.ts there). judge_reader can execute judge_org_plan and nothing else: no table
-- grant, so a leaked credential reveals org plans and cannot read or write any table.
--
-- The Worker reaches it through PostgREST: `apikey` is the project's publishable key and
-- the bearer is a JWT whose `role` claim is judge_reader. PostgREST switches to the role a
-- verified JWT names, so the JWT is signed by a key the project trusts. Minting and the
-- key's status are in observability-toolkit services/obtool-judge/README.md
-- § Supabase credential.
--
-- The plan comes back as the api_key_tier text plan_to_api_key_tier gives
-- (20260927000000): current_plan is free text ('free' is the phase-1 seed's name), and the
-- judge's cap must read a plan the way api-keys-create and the key quota do.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'judge_reader') then
    create role judge_reader nologin noinherit;
  end if;
end
$$;

-- PostgREST connects as `authenticator` and may switch only to roles granted to it.
grant judge_reader to authenticator;
grant usage on schema public to judge_reader;

-- SECURITY DEFINER runs as the owner, so judge_reader needs no grant on organizations.
-- The empty search_path makes every name below schema-qualified, so no caller can shadow
-- organizations or the mapping with an object of its own.
create or replace function public.judge_org_plan(p_org_id uuid)
returns table (current_plan text, billing_status text)
language sql
stable
security definer
set search_path = ''
as $$
  select public.plan_to_api_key_tier(o.current_plan)::text, o.billing_status
  from public.organizations o
  where o.id = p_org_id
$$;

-- Hosted default privileges grant EXECUTE on every new function in public to anon,
-- authenticated and service_role, on top of PostgreSQL's grant to PUBLIC (20261007010000).
-- Revoked from all but service_role: without this any signed-in user, or anyone holding
-- the publishable key, could read any org's plan.
revoke all on function public.judge_org_plan(uuid) from public, anon, authenticated;
grant execute on function public.judge_org_plan(uuid) to judge_reader;

comment on function public.judge_org_plan(uuid) is
  'An org''s plan (as api_key_tier text) and billing status, for observability-toolkit''s hosted judge daily cap. Callable by judge_reader and service_role only.';
