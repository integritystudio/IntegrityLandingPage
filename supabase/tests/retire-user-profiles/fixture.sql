-- Seed rows for the retire-user-profiles migration test. The schema comes from the
-- migrations before it (pg-harness.sh): users, api_keys and their policies as
-- the drop-client-write-policies migration left them, plus what this migration removes,
-- `user_profiles` with its four policies and FK and the `user_details` view that joins it.
-- Added here: the client-write-policies seed, and the `handle_new_user` trigger on
-- `auth.users` that fed user_profiles, which only production holds.

\ir ../client-write-policies/fixture.sql

-- Production's trigger function, verbatim (pg_get_functiondef 2026-10-06). It is in no
-- migration: the legacy app created it from the dashboard.
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path to 'public' as $$
  BEGIN
    INSERT INTO public.user_profiles (id, email, full_name, created_at, updated_at)
    VALUES (
      NEW.id,
      NEW.email,
      COALESCE(NEW.raw_user_meta_data->>'full_name', NULL),
      NOW(),
      NOW()
    );
    RETURN NEW;
  EXCEPTION
    WHEN unique_violation THEN
      RETURN NEW;
    WHEN OTHERS THEN
      RAISE WARNING 'Failed to create profile for user %: %', NEW.id, SQLERRM;
      RETURN NEW;
  END;
$$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- The customer's profile row (user_id set), and the legacy shape: a row keyed by a
-- Supabase Auth uuid with no user_id, as all 193 production rows were.
insert into public.user_profiles (id, user_id, email, full_name) values
  ('00000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000002', 'customer@test', 'Customer'),
  ('00000000-0000-0000-0000-0000000000c3', null, 'linked@test', null);
