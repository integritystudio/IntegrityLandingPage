-- Seed for the revoke-public-function-execute migration test. The schema, both reader roles
-- and every function the chain creates come from the migrations before it (FROM_MIGRATIONS
-- in run.sh); this adds the api-key-access seed, a table whose trigger shows the trigger
-- functions still fire, and the production-only functions.

\ir ../api-key-access/fixture.sql

create table public.touched (id int primary key, updated_at timestamptz);
insert into public.touched (id) values (1);

create trigger touched_updated_at before update on public.touched
  for each row execute function public.update_timestamp();

-- Three of the six production-only functions no migration creates, present before the
-- migration with production's default grants; the other three are left out, as on the dev
-- project, so the migration is shown to create and close them too.
create function public.update_org_billing(p_org_id uuid, p_billing_status text, p_plan_key text default null, p_bump_quota_version boolean default false)
returns void language plpgsql security definer as $$ begin raise exception 'fixture body, the migration replaces it'; end $$;
create function public.replace_entitlements(p_org_id uuid, p_entitlements jsonb)
returns void language plpgsql security definer as $$ begin raise exception 'fixture body, the migration replaces it'; end $$;
create function public.vault_get_secret(secret_id uuid)
returns text language plpgsql security definer set search_path to 'public' as $$ begin return 'fixture'; end $$;
