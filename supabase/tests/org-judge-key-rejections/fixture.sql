-- Seed rows for the org-judge-key-rejections test, on the users-tier-derivation orgs:
--   ...0a holds an openai key under alias org-a-openai-1 and a grok key.

\ir ../users-tier-derivation/fixture.sql

insert into public.org_judge_keys (organization_id, provider, byok_alias, provider_config_id) values
  ('00000000-0000-0000-0000-00000000000a', 'openai', 'org-a-openai-1', 'cfg-a-openai-1'),
  ('00000000-0000-0000-0000-00000000000a', 'grok', 'org-a-grok', 'cfg-a-grok');
