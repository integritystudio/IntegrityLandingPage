-- Fixture for the revoke-public-function-execute migration test.
--
-- Starts from the api-key-access fixture and its migration (both reader roles, the four
-- hosted roles, the hosted default privileges). Adds a stand-in, with production's
-- signature and grants, for every function the migration names that the chain below does
-- not already create, and three of the six production-only functions: the other three
-- are left out, as on the dev project, so the migration is shown to create and close
-- them too.

\ir ../api-key-access/fixture.sql
\ir ../../migrations/20261209010000_api_key_access.sql

alter table public.organizations add column quota_version bigint not null default 0;

create table public.entitlements (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  feature_key text not null,
  enabled boolean,
  hard_limit bigint,
  soft_limit bigint
);

create table public.touched (id int primary key, updated_at timestamptz);
insert into public.touched (id) values (1);

grant all on all tables in schema public to anon, authenticated, service_role;

-- Trigger functions (default grants: PUBLIC and, by default privilege, the API roles).
create function public.update_timestamp() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
create function public.assign_default_role() returns trigger language plpgsql security definer as $$
begin return new; end $$;
create function public.memberships_default_org() returns trigger language plpgsql security definer set search_path = '' as $$
begin return new; end $$;
create function public.upsert_daily_usage_bucket() returns trigger language plpgsql set search_path = '' as $$
begin return new; end $$;
create function public.users_stamp_default_org() returns trigger language plpgsql set search_path = '' as $$
begin return new; end $$;

create trigger touched_updated_at before update on public.touched
  for each row execute function public.update_timestamp();

-- Caller's-rights functions.
create function public.check_org_quota(org_id uuid, metric text, requested_units bigint) returns boolean
language sql as $$ select true $$;
create function public.create_audit_log_entry(org_id uuid, actor_id uuid, action text, target_type text, target_id text, old_vals jsonb, new_vals jsonb, meta jsonb) returns uuid
language sql as $$ select gen_random_uuid() $$;
create function public.enqueue_provisioning_job(job_type text, source text, dedupe_key text, org_id uuid, user_id uuid, payload jsonb) returns uuid
language sql as $$ select gen_random_uuid() $$;
create function public.get_org_daily_usage(org_id uuid, metric text, start_date date, end_date date) returns bigint
language sql as $$ select 0::bigint $$;
create function public.get_org_month_usage(org_id uuid) returns bigint
language sql as $$ select 0::bigint $$;

-- The resolver the organizations policy calls; PUBLIC already revoked, as in production.
create function public.user_ancestor_org_ids() returns setof uuid
language sql stable security definer set search_path = '' as $$
  select '00000000-0000-0000-0000-00000000000a'::uuid
$$;
revoke execute on function public.user_ancestor_org_ids() from public;

alter table public.organizations enable row level security;
create policy users_view_ancestor_orgs on public.organizations
  for select to authenticated using (id in (select public.user_ancestor_org_ids()));

-- Three of the six, present before the migration with production's grants.
create function public.update_org_billing(p_org_id uuid, p_billing_status text, p_plan_key text default null, p_bump_quota_version boolean default false)
returns void language plpgsql security definer as $$ begin raise exception 'fixture body, the migration replaces it'; end $$;
create function public.replace_entitlements(p_org_id uuid, p_entitlements jsonb)
returns void language plpgsql security definer as $$ begin raise exception 'fixture body, the migration replaces it'; end $$;
create function public.vault_get_secret(secret_id uuid)
returns text language plpgsql security definer set search_path to 'public' as $$ begin return 'fixture'; end $$;
