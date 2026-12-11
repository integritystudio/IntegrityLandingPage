-- One function for observability-toolkit's obtool-ingest: how long an org keeps its
-- stored judge turns (services/obtool-ingest/src/turn-content.ts, runTurnContentRetention),
-- read from the plan's data_retention_days (20261209030000) instead of a constant there.
-- Until this, data_retention_days was reported as an entitlement and enforced by nothing.
--
-- It returns the org's stored plan and billing status beside two day counts: the stored
-- plan's and the unpaid plan's. The caller applies the one entitlement rule the Workers
-- share (effectivePlan in observability-toolkit services/shared/org-plan.ts: the stored
-- plan while billing is active or trialing, else starter) and takes the matching count,
-- as api_key_access (20261209010000) leaves that rule to the caller.
--
-- Always one row. For an org id no organizations row holds, found is false, the plan and
-- status are null and stored_retention_days is the unpaid plan's, so the caller treats it
-- as an unpaid org. A null day count means the plan sets no limit.
--
-- Executed by key_auth_reader, the role obtool-ingest already reads api_key_access as, so
-- ingest needs no new credential. That widens the role by one read: an org's plan and
-- billing status, which api_key_access already returns for any key the caller holds.
-- SECURITY DEFINER runs as the owner, so the role needs no table grant; the empty
-- search_path makes every name below schema-qualified.
create or replace function public.org_data_retention(p_org_id uuid)
returns table (
  found boolean,
  current_plan text,
  billing_status text,
  stored_retention_days integer,
  unpaid_retention_days integer
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    o.id is not null,
    case when o.id is not null then public.plan_to_api_key_tier(o.current_plan)::text end,
    o.billing_status,
    (select p.data_retention_days from public.plans p
      where p.key = coalesce(public.plan_to_api_key_tier(o.current_plan)::text, 'starter')),
    (select p.data_retention_days from public.plans p where p.key = 'starter')
  from (select p_org_id as id) q
  left join public.organizations o on o.id = q.id;
$$;

comment on function public.org_data_retention(uuid) is
  'obtool-ingest turn retention: the org''s stored plan, billing status, and data_retention_days of its stored plan and of the unpaid plan. The caller applies effectivePlan.';

revoke all on function public.org_data_retention(uuid) from public, anon, authenticated;
grant execute on function public.org_data_retention(uuid) to key_auth_reader;

comment on column public.plans.data_retention_days is
  'Days an org on this plan keeps its data. NULL = no limit. Enforced for stored judge turns by observability-toolkit obtool-ingest (org_data_retention); reported as an entitlement elsewhere.';
