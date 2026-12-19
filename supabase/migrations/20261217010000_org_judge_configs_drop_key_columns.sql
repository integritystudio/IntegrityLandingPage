-- CONTRACT step of "one judge key per provider" (20261217000000_org_judge_keys.sql is the
-- expand step): drops the key columns that moved from org_judge_configs to org_judge_keys, and
-- the triggers that kept the previous receiver working.
--
-- 🔴 Apply this ONLY after both of these are live in the environment:
--   - the provisioning receiver that reads and writes org_judge_keys
--     (observability-toolkit services/api-provisioning-receiver). The receiver before it
--     reads byok_alias and provider_config_id from org_judge_configs, for every save, every
--     removal and its hourly orphan sweep; once the columns are gone each of those fails.
--   - a dashboard Worker that no longer selects key_preview from org_judge_configs
--     (observability-toolkit dashboard/worker/judge-config-routes.ts reads it directly).
-- A migration push applies every pending file, so keep this file out of the branch that is
-- pushed until then. After it, the receiver cannot be rolled back to the one-key version:
-- this is the step that is not reversible.
--
-- judge_org_config stopped reading these columns in the expand step, so nothing here changes
-- what the judge route is answered.
--
-- Safe to re-apply: every drop is IF EXISTS.

drop trigger if exists org_judge_configs_mirror_legacy_key on public.org_judge_configs;
drop trigger if exists org_judge_configs_drop_replaced_legacy_key on public.org_judge_configs;
drop function if exists public.org_judge_configs_mirror_legacy_key();

alter table public.org_judge_configs
  drop column if exists byok_alias,
  drop column if exists provider_config_id,
  drop column if exists key_preview;

comment on table public.org_judge_configs is
  'An org''s active judge: the provider and model it runs, one row per org. The provider''s key is in org_judge_keys. No row means the org names no judge. Service role only.';
