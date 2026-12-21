-- Seed rows for the judge-org-unset-reason test, on the users-tier-derivation orgs:
--   ...0a holds an anthropic key and has it active;
--   ...0b holds nothing;
--   ...0c holds an openai key and has chosen no model.

\ir ../users-tier-derivation/fixture.sql

insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id) values
  ('00000000-0000-0000-0000-00000000000a', 'anthropic', 'org-a-anthropic', 'cfg-a-anthropic'),
  ('00000000-0000-0000-0000-00000000000c', 'openai', 'org-c-openai', 'cfg-c-openai');

insert into public.org_judge_configs (organization_id, provider, model) values
  ('00000000-0000-0000-0000-00000000000a', 'anthropic', 'claude-haiku-5-5');
