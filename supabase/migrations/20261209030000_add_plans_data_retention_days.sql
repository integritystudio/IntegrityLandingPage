-- How long a plan keeps an org's data, as a column of the plan catalog.
--
-- The figure lived only in scripts/full-reconciliation.ts, which wrote it into
-- public.entitlements as a row per org (feature_key 'data_retention_days') until that
-- writer was removed on 2026-12-09 and its 12 production rows deleted. Entitlements are
-- derived from the plan row (workers/lib/entitlements.ts, UA01), so a per-plan limit
-- belongs here, beside monthly_units, requests_per_minute and concurrent_jobs, and the
-- projection carries it to every org on the plan.
--
-- NULL means no limit, as for the other three, though no plan uses it today. The values
-- were set on 2026-12-09 and differ from the script's above starter (it held growth 365
-- and enterprise unlimited): starter 30, growth 90, enterprise 365.
--
-- Nothing enforces the figure yet. It is what the API gateway reports an org is entitled
-- to; no job deletes data by it.
--
-- Apply before deploying an api-gateway that selects the column: PostgREST answers 400
-- for an unknown column, and the gateway then reports the org's explicit rows only.

alter table public.plans
  add column if not exists data_retention_days integer;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.plans'::regclass and conname = 'plans_data_retention_days_positive'
  ) then
    alter table public.plans
      add constraint plans_data_retention_days_positive check (data_retention_days > 0);
  end if;
end
$$;

comment on column public.plans.data_retention_days is
  'Days an org on this plan keeps its data. NULL = no limit. Reported as an entitlement; not enforced by any job.';

update public.plans set data_retention_days = 30 where key = 'starter';
update public.plans set data_retention_days = 90 where key = 'growth';
update public.plans set data_retention_days = 365 where key = 'enterprise';
