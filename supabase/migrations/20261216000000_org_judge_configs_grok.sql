-- Lets an org name an xAI model as its judge (env-settings docs/architecture/IDENTITY_KEY_RESOLUTION.md,
-- Workflow: per-org preference and key). `provider` holds AI Gateway's provider slug, and the gateway's
-- slug for xAI is `grok`: a provider config with that slug stores an org's xAI key and a request through
-- the gateway's /grok path with its `cf-aig-byok-alias` is answered on that key (measured on the dev
-- gateway, 2026-12-16).
--
-- Drop-and-add, so a re-apply leaves the same check.

alter table public.org_judge_configs drop constraint if exists org_judge_configs_provider_check;
alter table public.org_judge_configs
  add constraint org_judge_configs_provider_check check (provider in ('anthropic', 'openai', 'grok'));
