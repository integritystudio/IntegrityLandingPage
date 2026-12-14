-- What a hosted Supabase project provides before the first migration runs: the API roles,
-- the auth, extensions and vault schemas, and the auth helpers policies call. Not the app
-- schema: that comes from supabase/migrations, applied in order by pg-harness.sh.
--
-- The cluster's superuser (pgtest) stands in for `postgres`, which owns every migrated object
-- on the hosted project; a `postgres` role exists only so migrations that name it can grant to it.

create role postgres;
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
create role authenticator login noinherit;
create role supabase_auth_admin nologin noinherit;
grant anon, authenticated, service_role to authenticator;

create schema extensions;
create extension if not exists pgcrypto with schema extensions;
alter database testdb set search_path = public, extensions;
set search_path = public, extensions;

grant usage on schema public to anon, authenticated, service_role;
grant usage on schema extensions to anon, authenticated, service_role;

-- Hosted default privileges: every table and function a migration creates in public is
-- granted to the API roles unless the migration revokes it.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;

create schema auth;
grant usage on schema auth to anon, authenticated, service_role, supabase_auth_admin;

create table auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  raw_user_meta_data jsonb,
  raw_app_meta_data jsonb,
  created_at timestamptz default now()
);

-- PostgREST sets request.jwt.claims per request; tests set it with set_config.
create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;

-- As on the hosted project, uid() and role() read the setting themselves rather than call
-- auth.jwt(): Postgres inlines them into RLS policies with the caller's privileges, and a
-- nested auth.jwt() would need USAGE on schema auth that a custom role does not have.
create function auth.uid() returns uuid language sql stable as $$
  select nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid
$$;

create function auth.role() returns text language sql stable as $$
  select nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'
$$;

grant execute on all functions in schema auth to anon, authenticated, service_role, supabase_auth_admin;

create schema vault;

create table vault.secrets (
  id uuid primary key default gen_random_uuid(),
  name text unique,
  description text not null default '',
  secret text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create view vault.decrypted_secrets as
  select id, name, description, secret, secret as decrypted_secret, created_at, updated_at
  from vault.secrets;
